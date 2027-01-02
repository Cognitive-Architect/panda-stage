import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import { realpathSync, rmSync, symlinkSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { buildProjectWithAnimation } from '../unit/domain/testProject';
import { CharacterService } from '../../src/domain/services/CharacterService';
import { readImageSourceEvidence, recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createProductionRecoveryStore } from '../../src/main/ipc/desktop-automation-production-recovery';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { ProductionCacheManager } from '../../src/main/services/ProductionCacheManager';
import { EpisodeProductionService } from '../../src/main/services/EpisodeProductionService';
import * as scenes from '../../src/domain/scene/sceneInput';
import * as localSpeech from '../../src/main/services/episode-local-voice';
import { MediaInspectionService } from '../../src/main/services/MediaInspectionService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { EpisodeCompileCreateCommand } from '../../src/shared/episode-production';
import { OwnedTreeLedger, pinOwnedDirectory } from '../../src/main/services/owned-directory';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';

vi.mock('node:fs/promises', { spy: true });
vi.mock('electron', () => ({ BrowserWindow: class {} }));

it('compiles authorized local media and exact recorded dialogue to a reopenable native project without an editor', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-compile-create-'));
  const source = path.join(root, 'sources'), output = path.join(root, 'output');
  await mkdir(source); await mkdir(output);
  const background = path.join(source, '背景.png'), voice = path.join(source, '旁白.wav');
  const png = await readFile('demo-project/assets/bamboo-background.png');
  const wave = Buffer.alloc(44 + 8000);
  wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8); wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22); wave.writeUInt32LE(8000, 24);
  wave.writeUInt32LE(16000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
  wave.write('data', 36); wave.writeUInt32LE(wave.length - 44, 40);
  await writeFile(background, png); await writeFile(voice, wave);
  const shelf = createArsenalShelf(root);
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const audioProbe = new FFmpegAdapter(process.platform === 'win32' ? { ffmpegPath: path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe'),
    ffprobePath: path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') } : { ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' });
  const owner = () => new EpisodeProductionService({ audioProbe } as unknown as ConstructorParameters<typeof EpisodeProductionService>[0]);
  const service = owner();
  const stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, getWindow: () => null,
    userData: root, appVersion: 'test', cliFile: 'test', libraryShelf: shelf, episodeProduction: service });
  try {
    const descriptor = (await readdir(root)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(root, descriptor));
    const { data: { sessionId } } = await run('session.info');
    const operationId = randomUUID();
    const command = { mode: 'create', sessionId, operationId };
    const action = { kind: 'submit', parentDirectory: output, name: '正式合成', media: { bg: background, voice },
      recordings: { '1': 'voice' }, sheet: { version: 2, source: { key: 'opening', version: '1' }, operation: 'create',
        productionMode: 'strict', authorizationRefs: [], deliveryChecks: [], shots: [{ key: 'first', fidelity: 'script-cast',
          script: '镜头：开场\n时长：1800ms\n背景：背景\n对白：\n旁白：开始了。' }] } };
    const submit = () => run('episode.compile', { ...command, action });
    const status = () => run('episode.compile', { ...command, action: { kind: 'status' } });
    const admit = (params: object) => vi.waitFor(async () => expect(await run('episode.compile', params)).toMatchObject({ data: { status: 'running' } }), { timeout: 5000 });
    await shelf.setAgentAccess(source, { level: 4 }); await shelf.setAgentAccess(output, { level: 5 });
    expect(await submit()).toMatchObject({ data: { status: 'running' } });
    await vi.waitFor(async () => expect((await status()).data.status).not.toBe('running'), { timeout: 5000 });
    const data = (await status()).data;
    expect(data, JSON.stringify(data)).toMatchObject({ status: 'completed', projectRoot: expect.any(String) });
    const reopened = await new ProjectService().openReadOnly(data.projectRoot);
    expect(reopened.project.shots).toHaveLength(1);
    const shot = reopened.project.shots[0]!;
    expect(shot.name).toBe('开场'); expect(shot.backgroundLayerId).toBeTruthy();
    expect(shot.dialogues[0]).toMatchObject({ text: '开始了。', speakerType: 'narrator' });
    const clip = shot.audioClips.find(clip => clip.id === shot.dialogues[0]!.audioClipId)!;
    expect(clip.endMs - clip.startMs).toBe(500);
    const asset = reopened.project.assets.find(asset => asset.id === clip.assetId)!;
    expect(asset.sha256).toBe(createHash('sha256').update(wave).digest('hex'));
    expect(await readFile(path.join(data.projectRoot, asset.relativePath))).toEqual(wave);
    const receipt = JSON.parse(await readFile(data.receiptPath, 'utf8'));
    expect(receipt).toMatchObject({ operationId, projectId: reopened.project.id, shots: [{ key: 'first', shotId: shot.id }] });
    expect(JSON.stringify(receipt)).not.toContain(source);
    expect(await submit()).toMatchObject({ data: { status: 'completed', projectId: reopened.project.id, phase: '复用' } });
    expect(await readdir(output)).toEqual(['正式合成.pandastage']);
    const restarted = owner();
    const request = EpisodeCompileCreateCommand.parse({ name: 'episode.compile', ...command, action });
    const compileRecovery = createProductionRecoveryStore(root).episodeCompile;
    await restarted.runCompile(request, shelf, compileRecovery);
    await vi.waitFor(async () => expect(await restarted.runCompile({ ...request, action: { kind: 'status' } }, shelf, compileRecovery)).toMatchObject({
      status: 'completed', phase: '复用', projectId: reopened.project.id }));
    expect(await run('help', { command: 'episode.compile' })).toMatchObject({ data: { headlessModes: ['create'], requiresEditor: false } });

    const settle = async (name: string, productionMode: 'strict' | 'draft') => {
      const params = { ...command, operationId: randomUUID() };
      await admit({ ...params, action: { ...action, name, recordings: {}, sheet: { ...action.sheet, productionMode } } });
      const current = () => run('episode.compile', { ...params, action: { kind: 'status' } });
      await vi.waitFor(async () => expect((await current()).data.status).not.toBe('running'), { timeout: 5000 });
      return (await current()).data;
    };
    const strict = await settle('缺录音严格', 'strict');
    expect(strict).toMatchObject({ status: 'failed', gaps: { missingRecordings: [1] } });
    expect(await readdir(output)).not.toContain('缺录音严格.pandastage');
    const draft = await settle('缺录音草稿', 'draft');
    expect(draft, JSON.stringify(draft)).toMatchObject({ status: 'completed', delivery: 'editable-project-with-gaps', gaps: { missingRecordings: [1] } });
    const pending = await new ProjectService().openReadOnly(draft.projectRoot);
    expect(pending.project.shots[0]!.dialogues[0]).toMatchObject({ text: '开始了。' });
    expect(pending.project.shots[0]!.audioClips).toHaveLength(0);
    const beforeCancel = new Set(await readdir(output));
    let release!: () => void, entered = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const actualImport = AssetImportService.prototype.importCandidates;
    const probe = vi.spyOn(AssetImportService.prototype, 'importCandidates').mockImplementationOnce(async function (this: AssetImportService, ...args) {
      entered = true; await gate; return actualImport.apply(this, args);
    });
    const cancelOp = { ...command, operationId: randomUUID() };
    try {
      await admit({ ...cancelOp, action: { ...action, name: '已取消' } });
      await vi.waitFor(() => expect(entered).toBe(true));
      await shelf.setAgentAccess(output, { level: 4 });
      expect(await run('episode.compile', { ...cancelOp, action: { kind: 'cancel' } })).toMatchObject({ data: { status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L5' } });
      await shelf.setAgentAccess(output, { level: 3 });
      expect(await run('episode.compile', { ...cancelOp, action: { kind: 'status' } })).toMatchObject({ data: { status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4' } });
      await shelf.setAgentAccess(output, { level: 5 });
      expect(await run('episode.compile', { ...cancelOp, action: { kind: 'cancel' } })).toMatchObject({ data: { cancelAccepted: true } });
      release();
      await vi.waitFor(async () => expect(await run('episode.compile', { ...cancelOp, action: { kind: 'status' } })).toMatchObject({ data: { status: 'cancelled' } }), { timeout: 5000 });
      expect(new Set(await readdir(output))).toEqual(beforeCancel);
    } finally { release(); probe.mockRestore(); }
    // Unknown content may appear even inside our still-identical directory.
    // A cancelled job can retire only the outputs it actually created.
    let releaseUnknown!: () => void, unknownEntered = false;
    const unknownGate = new Promise<void>(resolve => { releaseUnknown = resolve; });
    const unknownProbe = vi.spyOn(AssetImportService.prototype, 'importCandidates').mockImplementationOnce(async function (this: AssetImportService, ...args) {
      unknownEntered = true; await unknownGate; return actualImport.apply(this, args);
    });
    const unknownOp = { ...command, operationId: randomUUID() };
    let stageWithUnknown: string | undefined;
    try {
      await admit({ ...unknownOp, action: { ...action, name: '暂存未知文件' } });
      await vi.waitFor(() => expect(unknownEntered).toBe(true));
      stageWithUnknown = path.join(output, (await readdir(output)).find(name => name.startsWith('.episode-'))!);
      await writeFile(path.join(stageWithUnknown, 'independent-user-file.txt'), 'not created by this task');
      expect(await run('episode.compile', { ...unknownOp, action: { kind: 'cancel' } })).toMatchObject({ data: { cancelAccepted: true } });
      releaseUnknown();
      await vi.waitFor(async () => expect(await run('episode.compile', { ...unknownOp, action: { kind: 'status' } })).toMatchObject({ data: { status: 'cancelled' } }), { timeout: 5000 });
      expect(await readFile(path.join(stageWithUnknown, 'independent-user-file.txt'), 'utf8')).toBe('not created by this task');
      expect(await readdir(stageWithUnknown)).toEqual(['independent-user-file.txt']);
      expect(await run('episode.compile', { ...unknownOp, action: { kind: 'status' } })).toMatchObject({ data: { cleanupPending: true } });
      expect(await restarted.runCompile({ ...request, operationId: unknownOp.operationId, action: { kind: 'status' } },
        shelf, compileRecovery)).toMatchObject({ status: 'unknown' });
    } finally { releaseUnknown(); unknownProbe.mockRestore(); if (stageWithUnknown) await rm(stageWithUnknown, { recursive: true, force: true }); }

    // Cancellation must never recursively clean up a different directory at
    // the same staging spelling after an asynchronous import dispatch.
    let releaseMoved!: () => void, movedEntered = false;
    const movedGate = new Promise<void>(resolve => { releaseMoved = resolve; });
    const movedProbe = vi.spyOn(AssetImportService.prototype, 'importCandidates').mockImplementationOnce(async function (this: AssetImportService, ...args) {
      movedEntered = true; await movedGate; return actualImport.apply(this, args);
    });
    const movedOp = { ...command, operationId: randomUUID() };
    const moved = path.join(output, 'original-staging-moved');
    let replacement: string | undefined;
    try {
      await admit({ ...movedOp, action: { ...action, name: '替换目录取消' } });
      await vi.waitFor(() => expect(movedEntered).toBe(true));
      replacement = path.join(output, (await readdir(output)).find(name => name.startsWith('.episode-'))!);
      await rename(replacement, moved);
      await mkdir(replacement);
      await writeFile(path.join(replacement, 'unrelated.txt'), 'must preserve unknown replacement');
      expect(await run('episode.compile', { ...movedOp, action: { kind: 'cancel' } })).toMatchObject({ data: { cancelAccepted: true } });
      releaseMoved();
      await vi.waitFor(async () => expect((await run('episode.compile', { ...movedOp, action: { kind: 'status' } })).data.status).not.toBe('running'), { timeout: 5000 });
      expect(await readFile(path.join(replacement, 'unrelated.txt'), 'utf8')).toBe('must preserve unknown replacement');
      expect(await readdir(moved)).toContain('Assembly.pandastage');
      expect(await run('episode.compile', { ...movedOp, action: { kind: 'status' } })).toMatchObject({ data: { cleanupPending: true } });
      expect(await readdir(output)).not.toContain('替换目录取消.pandastage');
    } finally {
      releaseMoved(); movedProbe.mockRestore();
      if (replacement) await rm(replacement, { recursive: true, force: true });
      await rm(moved, { recursive: true, force: true });
    }
    // The same identity holds through the formal ProjectService publication
    // boundary: a different directory at the reserved destination survives.
    const finalName = '最终预约替换', finalRoot = path.join(output, finalName + '.pandastage');
    const movedFinal = path.join(output, 'original-final-moved');
    const realCreate = ProjectFileSystemService.prototype.createProjectTree;
    const finalProbe = vi.spyOn(ProjectFileSystemService.prototype, 'createProjectTree').mockImplementation(async function (this: ProjectFileSystemService, ...args) {
      await realCreate.apply(this, args);
      if (path.basename(args[0]) !== path.basename(finalRoot)) return;
      await rename(finalRoot, movedFinal);
      await mkdir(finalRoot);
      await writeFile(path.join(finalRoot, 'unrelated.txt'), 'do not overwrite');
    });
    const publication = vi.spyOn(ProjectService.prototype, 'publishEpisode');
    const finalOp = { ...command, operationId: randomUUID() };
    try {
      await admit({ ...finalOp, action: { ...action, name: finalName } });
      // A status read can already report scopeDenied between rename and mkdir.
      // Check preservation only after the actual publish and its rollback settled.
      await vi.waitFor(() => expect(publication.mock.settledResults[0]?.type).toBe('rejected'), { timeout: 5000 });
      await vi.waitFor(async () => expect(await run('episode.compile', { ...finalOp, action: { kind: 'status' } })).toMatchObject({
        data: { status: 'failed', cleanupPending: true } }), { timeout: 5000 });
      expect(await readFile(path.join(finalRoot, 'unrelated.txt'), 'utf8')).toBe('do not overwrite');
      expect(await readdir(finalRoot)).toEqual(['unrelated.txt']);
      expect(await readdir(movedFinal)).toContain('assets');
    } finally {
      publication.mockRestore();
      finalProbe.mockRestore();
      await rm(finalRoot, { recursive: true, force: true }); await rm(movedFinal, { recursive: true, force: true });
    }
    // The raw spelling's default grant must not override a downgraded
    // canonical grant while a request through an output directory alias waits.
    const alias = path.join(root, 'output-alias');
    await symlink(output, alias, 'junction');
    let releaseAlias!: () => void, aliasEntered = false;
    const aliasGate = new Promise<void>(resolve => { releaseAlias = resolve; });
    const aliasProbe = vi.spyOn(AssetImportService.prototype, 'importCandidates').mockImplementationOnce(async function (this: AssetImportService, ...args) {
      aliasEntered = true; await aliasGate; return actualImport.apply(this, args);
    });
    const aliasOp = { ...command, operationId: randomUUID() };
    try {
      await admit({ ...aliasOp, action: { ...action, parentDirectory: alias, name: '别名授权' } });
      await vi.waitFor(() => expect(aliasEntered).toBe(true));
      const otherOutput = path.join(root, 'different-output');
      await mkdir(otherOutput);
      await rm(alias, { force: true });
      await symlink(otherOutput, alias, 'junction');
      expect(await run('episode.compile', { ...aliasOp, action: { kind: 'status' } })).toMatchObject({ data: { status: 'failed', cleanupPending: true } });
      expect(await run('episode.compile', { ...aliasOp, action: { kind: 'cancel' } })).toMatchObject({ data: { status: 'failed' } });
      expect(await readdir(otherOutput)).toEqual([]);
      await rm(alias, { force: true }); await symlink(output, alias, 'junction');
      await shelf.setAgentAccess(output, { level: 4 });
      expect(await run('episode.compile', { ...aliasOp, action: { kind: 'cancel' } })).toMatchObject({ data: { status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L5' } });
      await shelf.setAgentAccess(output, { level: 3 });
      expect(await run('episode.compile', { ...aliasOp, action: { kind: 'status' } })).toMatchObject({ data: { status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4' } });
      await shelf.setAgentAccess(output, { level: 5 });
      expect(await run('episode.compile', { ...aliasOp, action: { kind: 'cancel' } })).toMatchObject({ data: { cancelAccepted: true } });
      releaseAlias();
      await vi.waitFor(async () => expect(await run('episode.compile', { ...aliasOp, action: { kind: 'status' } })).toMatchObject({ data: { status: 'cancelled' } }), { timeout: 5000 });
    } finally { releaseAlias(); aliasProbe.mockRestore(); await rm(alias, { force: true }); }

    // Even in an owned assets directory, a leaf inserted by another writer
    // is not this job's output. Fail exclusive publication, keep its bytes.
    const collisionName = '素材文件冲突', collisionRoot = path.join(output, collisionName + '.pandastage');
    let unknownLeaf: string | undefined;
    const foreign = path.join(source, 'foreign.bin');
    await writeFile(foreign, 'foreign bytes');
    const realCopy = ProjectFileSystemService.prototype.copyProjectAssets;
    const collisionProbe = vi.spyOn(ProjectFileSystemService.prototype, 'copyProjectAssets').mockImplementation(async function (this: ProjectFileSystemService, ...args) {
      if (path.basename(args[1]) === path.basename(collisionRoot)) {
        unknownLeaf = path.join(collisionRoot, args[2][0]!);
        try { await symlink(foreign, unknownLeaf, 'file'); }
        catch (error) {
          if (process.platform !== 'win32' || !['EPERM','EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          await writeFile(unknownLeaf, 'foreign bytes');
        }
      }
      return realCopy.apply(this, args);
    });
    const collisionOp = { ...command, operationId: randomUUID() };
    try {
      await admit({ ...collisionOp, action: { ...action, name: collisionName } });
      await vi.waitFor(async () => expect((await run('episode.compile', { ...collisionOp, action: { kind: 'status' } })).data.status).not.toBe('running'), { timeout: 5000 });
      expect(await readFile(foreign, 'utf8')).toBe('foreign bytes');
      expect(await readFile(unknownLeaf!, 'utf8')).toBe('foreign bytes');
      expect(await run('episode.compile', { ...collisionOp, action: { kind: 'status' } })).toMatchObject({ data: { status: 'failed', cleanupPending: true } });
      expect(await readdir(collisionRoot)).not.toContain('project.json');
    } finally { collisionProbe.mockRestore(); await rm(collisionRoot, { recursive: true, force: true }); }
    // The staged native asset is mutable until formal publication. The
    // final project must not claim its original digest after a byte change.
    const mutateName = '已导入素材篡改';
    const realPublish = ProjectService.prototype.publishEpisode;
    const mutateProbe = vi.spyOn(ProjectService.prototype, 'publishEpisode').mockImplementationOnce(async function (this: ProjectService, ...args) {
      const changed = path.join(args[2], args[1].assets[0]!.relativePath);
      const data = await readFile(changed);
      data[data.length - 1] = data[data.length - 1]! ^ 1;
      await writeFile(changed, data);
      return realPublish.apply(this, args);
    });
    const mutateOp = { ...command, operationId: randomUUID() };
    try {
      await admit({ ...mutateOp, action: { ...action, name: mutateName } });
      await vi.waitFor(async () => expect(await run('episode.compile', { ...mutateOp, action: { kind: 'status' } })).toMatchObject({ data: { status: 'failed', operationId: mutateOp.operationId } }), { timeout: 5000 });
      expect(mutateProbe).toHaveBeenCalledOnce();
      expect(await readdir(output)).not.toContain(mutateName + '.pandastage');
      expect(await readFile(voice)).toEqual(wave);
    } finally { mutateProbe.mockRestore(); }

    // A guarded final asset's incoming digest does not establish the bytes
    // left at its destination after the writer closes.
    const outputMutateName = '成片素材同文件篡改';
    const outputMutateRoot = path.join(output, outputMutateName + '.pandastage');
    let modifiedAsset: string | undefined, modifiedBytes: Buffer | undefined;
    const { open: actualOpen } = await vi.importActual<typeof fsPromises>('node:fs/promises');
    // Keep this writer-race regression on the cross-volume fallback.
    const { link: actualLinkAsset } = await vi.importActual<typeof fsPromises>('node:fs/promises');
    const crossDevice = vi.spyOn(fsPromises, 'link').mockImplementation(async (from, to) => {
      if (path.basename(path.dirname(String(to))) === 'assets') throw Object.assign(Error('cross-volume'), { code: 'EXDEV' });
      await actualLinkAsset(from, to);
    });
    const outputMutateProbe = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      const handle = await actualOpen(...args);
      if (args[1] === 'wx' && typeof args[0] === 'string' &&
          path.basename(path.dirname(args[0])) === 'assets' &&
          path.basename(path.dirname(path.dirname(args[0]))) === path.basename(outputMutateRoot)) {
        const target = args[0];
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          if (modifiedAsset) return;
          modifiedAsset = target; modifiedBytes = await readFile(target);
          modifiedBytes[modifiedBytes.length - 1] = modifiedBytes[modifiedBytes.length - 1]! ^ 1;
          await writeFile(target, modifiedBytes);
        };
      }
      return handle;
    });
    const outputMutateOp = { ...command, operationId: randomUUID() };
    try {
      await admit({ ...outputMutateOp, action: { ...action, name: outputMutateName } });
      await vi.waitFor(async () => expect((await run('episode.compile', { ...outputMutateOp, action: { kind: 'status' } })).data.status).not.toBe('running'), { timeout: 5000 });
      expect(modifiedAsset).toBeDefined();
      expect(await run('episode.compile', { ...outputMutateOp, action: { kind: 'status' } })).toMatchObject({ data: { status: 'failed', cleanupPending: true } });
      expect(await readFile(modifiedAsset!)).toEqual(modifiedBytes);
      expect(await readdir(outputMutateRoot)).not.toContain('project.json');
    } finally { crossDevice.mockRestore(); outputMutateProbe.mockRestore(); await rm(outputMutateRoot, { recursive: true, force: true }); }

    // A receipt is a formal recovery contract, not merely an owned inode.
    // Same-inode edits after its writer closes invalidate publication.
    const receiptName = '回执同文件篡改', receiptRoot = path.join(output, receiptName + '.pandastage');
    const realWrite = ProjectFileSystemService.prototype.writeProjectFileAtomically;
    let editedReceipt: Buffer | undefined;
    const receiptProbe = vi.spyOn(ProjectFileSystemService.prototype, 'writeProjectFileAtomically').mockImplementation(async function (this: ProjectFileSystemService, ...args) {
      if (path.basename(args[0]) === path.basename(receiptRoot)) {
        const receiptPath = path.join(receiptRoot, 'episode-receipt.json');
        editedReceipt = await readFile(receiptPath);
        // Keep the same inode and size; alter a valid JSON value.
        const offset = editedReceipt.indexOf('editable-project');
        expect(offset).toBeGreaterThan(-1);
        editedReceipt[offset] = 'X'.charCodeAt(0);
        await writeFile(receiptPath, editedReceipt);
      }
      return realWrite.apply(this, args);
    });
    const receiptOp = { ...command, operationId: randomUUID() };
    try {
      await admit({ ...receiptOp, action: { ...action, name: receiptName } });
      await vi.waitFor(async () => expect((await run('episode.compile', { ...receiptOp, action: { kind: 'status' } })).data.status).not.toBe('running'), { timeout: 5000 });
      expect(await run('episode.compile', { ...receiptOp, action: { kind: 'status' } })).toMatchObject({ data: { status: 'failed', cleanupPending: true } });
      expect(await readFile(path.join(receiptRoot, 'episode-receipt.json'))).toEqual(editedReceipt);
      expect(await readdir(receiptRoot)).not.toContain('project.json');
    } finally { receiptProbe.mockRestore(); await rm(receiptRoot, { recursive: true, force: true }); }

    // The private temporary project document must also match the authored
    // bytes before its exclusive link can become a formal project.json.
    const tempName = '工程临时同文件篡改', tempRoot = path.join(output, tempName + '.pandastage');
    let editedTemp: Buffer | undefined, editedTempPath: string | undefined;
    const tempProbe = vi.spyOn(ProjectFileSystemService.prototype, 'writeProjectFileAtomically').mockImplementation(async function (this: ProjectFileSystemService, ...args) {
      if (path.basename(args[0]) !== path.basename(tempRoot)) return realWrite.apply(this, args);
      const injected = new ProjectFileSystemService({ beforeAtomicReplace: async ({ temporaryPath }) => {
        editedTempPath = temporaryPath;
        editedTemp = await readFile(temporaryPath);
        const offset = editedTemp.indexOf('schemaVersion');
        expect(offset).toBeGreaterThan(-1);
        editedTemp[offset] = 'X'.charCodeAt(0);
        await writeFile(temporaryPath, editedTemp);
      } });
      return realWrite.apply(injected, args);
    });
    const tempOp = { ...command, operationId: randomUUID() };
    try {
      await admit({ ...tempOp, action: { ...action, name: tempName } });
      await vi.waitFor(async () => expect((await run('episode.compile', { ...tempOp, action: { kind: 'status' } })).data.status).not.toBe('running'), { timeout: 5000 });
      expect(await run('episode.compile', { ...tempOp, action: { kind: 'status' } })).toMatchObject({ data: { status: 'failed', cleanupPending: true } });
      expect(await readFile(editedTempPath!)).toEqual(editedTemp);
      expect(await readdir(tempRoot)).not.toContain('project.json');
    } finally { tempProbe.mockRestore(); await rm(tempRoot, { recursive: true, force: true }); }

    // The write owner may have linked the document already, but a changed
    // receipt or document before final acknowledgement remains incompatible.
    for (const [leaf, needle] of [['episode-receipt.json', 'editable-project'], ['project.json', 'schemaVersion']] as const) {
      const name = '发布后篡改-' + leaf, targetRoot = path.join(output, name + '.pandastage');
      let edited: Buffer | undefined;
      const afterProbe = vi.spyOn(ProjectFileSystemService.prototype, 'writeProjectFileAtomically').mockImplementation(async function (this: ProjectFileSystemService, ...args) {
        await realWrite.apply(this, args);
        if (path.basename(args[0]) !== path.basename(targetRoot)) return;
        const target = path.join(targetRoot, leaf);
        edited = await readFile(target);
        const offset = edited.indexOf(needle);
        expect(offset).toBeGreaterThan(-1);
        edited[offset] = 'X'.charCodeAt(0);
        await writeFile(target, edited);
      });
      const afterOp = { ...command, operationId: randomUUID() };
      try {
        await admit({ ...afterOp, action: { ...action, name } });
        await vi.waitFor(async () => expect((await run('episode.compile', { ...afterOp, action: { kind: 'status' } })).data.status).not.toBe('running'), { timeout: 5000 });
        expect(await run('episode.compile', { ...afterOp, action: { kind: 'status' } })).toMatchObject({ data: { status: 'failed', cleanupPending: true } });
        expect(await readFile(path.join(targetRoot, leaf))).toEqual(edited);
      } finally { afterProbe.mockRestore(); await rm(targetRoot, { recursive: true, force: true }); }
    }

    // A valid installation must remain compatible all the way through the
    // asynchronous cleanup of its private staging tree and acknowledgement.
    const lateName = '清理结算后回执变化', lateRoot = path.join(output, lateName + '.pandastage');
    const realCleanup = OwnedTreeLedger.prototype.cleanupWithin;
    let lateReceipt: Buffer | undefined;
    const lateProbe = vi.spyOn(OwnedTreeLedger.prototype, 'cleanupWithin').mockImplementationOnce(async function (this: OwnedTreeLedger, ...args) {
      const result = await realCleanup.apply(this, args);
      const receiptPath = path.join(lateRoot, 'episode-receipt.json');
      lateReceipt = await readFile(receiptPath);
      lateReceipt[lateReceipt.indexOf('editable-project')] = 'X'.charCodeAt(0);
      await writeFile(receiptPath, lateReceipt);
      return result;
    });
    const lateOp = { ...command, operationId: randomUUID() };
    try {
      await admit({ ...lateOp, action: { ...action, name: lateName } });
      await vi.waitFor(async () => expect((await run('episode.compile', { ...lateOp, action: { kind: 'status' } })).data.status).not.toBe('running'), { timeout: 5000 });
      expect(await run('episode.compile', { ...lateOp, action: { kind: 'status' } })).toMatchObject({ data: { status: 'failed', cleanupPending: true } });
      expect(await readFile(path.join(lateRoot, 'episode-receipt.json'))).toEqual(lateReceipt);
      expect(await readdir(lateRoot)).toContain('project.json');
    } finally { lateProbe.mockRestore(); await rm(lateRoot, { recursive: true, force: true }); }

    // The final project.json is also a reserved new file, not a normal
    // edit replacement. A foreign document appearing before install wins.
    const documentName = '工程文档冲突', documentRoot = path.join(output, documentName + '.pandastage');
    const documentProbe = vi.spyOn(ProjectFileSystemService.prototype, 'writeProjectFileAtomically').mockImplementation(async function (this: ProjectFileSystemService, ...args) {
      if (path.basename(args[0]) === path.basename(documentRoot)) await writeFile(path.join(documentRoot, 'project.json'), 'foreign document');
      return realWrite.apply(this, args);
    });
    const documentOp = { ...command, operationId: randomUUID() };
    try {
      await admit({ ...documentOp, action: { ...action, name: documentName } });
      await vi.waitFor(async () => expect((await run('episode.compile', { ...documentOp, action: { kind: 'status' } })).data.status).not.toBe('running'), { timeout: 5000 });
      const documentStatus = (await run('episode.compile', { ...documentOp, action: { kind: 'status' } })).data;
      expect(documentStatus, JSON.stringify(documentStatus)).toMatchObject({ status: 'failed', cleanupPending: true });
      expect(await readFile(path.join(documentRoot, 'project.json'), 'utf8')).toBe('foreign document');
      expect(await run('episode.compile', { ...documentOp, action: { kind: 'status' } })).toMatchObject({ data: { status: 'failed', cleanupPending: true } });
    } finally { documentProbe.mockRestore(); await rm(documentRoot, { recursive: true, force: true }); }
    await shelf.setAgentAccess(source, { level: 3 });
    const denied = { ...command, operationId: randomUUID() };
    await admit({ ...denied, action: { ...action, name: '越权新建' } });
    await vi.waitFor(async () => expect(await run('episode.compile', { ...denied, action: { kind: 'status' } })).toMatchObject({ data: { status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4' } }));
    expect(new Set(await readdir(output))).toEqual(beforeCancel);
  } finally { await stop(); shelf.close(); await rm(root, { recursive: true, force: true }); }
}, 20000);

type CompileFixtureResult = { status: string; projectRoot: string; projectId: string; receiptPath: string; gaps?: unknown };

async function withCompileRecoveryFixture(check: (fixture: {
  root: string; output: string; source: string; wave: Buffer;
  action: Extract<ReturnType<typeof EpisodeCompileCreateCommand.parse>['action'], { kind: 'submit' }>;
  submit: (operationId: string, action: Extract<ReturnType<typeof EpisodeCompileCreateCommand.parse>['action'], { kind: 'submit' }>) => Promise<CompileFixtureResult>;
  status: (operationId: string) => Promise<CompileFixtureResult>;
  settle: (operationId: string) => Promise<CompileFixtureResult>;
  restart: () => Promise<void>;
  call: (name: string, params: object) => Promise<CompileFixtureResult>;
  shelf: ReturnType<typeof createArsenalShelf>;
}) => Promise<void>, cacheVoices = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-compile-recovery-'));
  const source = path.join(root, 'sources'), output = path.join(root, 'output');
  await mkdir(source); await mkdir(output);
  const background = path.join(source, '背景.png'), voice = path.join(source, '旁白.wav');
  const png = await readFile('demo-project/assets/bamboo-background.png');
  const wave = Buffer.alloc(44 + 8000);
  wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8); wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22); wave.writeUInt32LE(8000, 24);
  wave.writeUInt32LE(16000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
  wave.write('data', 36); wave.writeUInt32LE(wave.length - 44, 40);
  await writeFile(background, png); await writeFile(voice, wave);
  const shelf = createArsenalShelf(root);
  const audioProbe = new FFmpegAdapter(process.platform === 'win32' ? { ffmpegPath: path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe'),
    ffprobePath: path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') } : { ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' });
  let stop: Awaited<ReturnType<typeof startDesktopAutomation>> | undefined;
  let run: Awaited<ReturnType<typeof desktopAutomationSocket>>;
  let sessionId: string;
  const restart = async () => {
    await stop?.();
    const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
    const productionCache = cacheVoices ? new ProductionCacheManager({ rootDir: path.join(root, 'cache'), allowTempDirForTests: true }) : undefined;
    const service = new EpisodeProductionService({ audioProbe, productionCache } as unknown as ConstructorParameters<typeof EpisodeProductionService>[0]);
    stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, getWindow: () => null,
      userData: root, appVersion: 'test', cliFile: 'test', libraryShelf: shelf, episodeProduction: service });
    const descriptor = (await readdir(root)).find(name => name.startsWith('desktop-automation-'))!;
    run = await desktopAutomationSocket(path.join(root, descriptor));
    sessionId = (await run('session.info')).data.sessionId;
  };
  try {
    await shelf.setAgentAccess(source, { level: 4 }); await shelf.setAgentAccess(output, { level: 5 });
    await restart();
    const action = EpisodeCompileCreateCommand.parse({ name: 'episode.compile', mode: 'create', sessionId: sessionId!, operationId: randomUUID(),
      action: { kind: 'submit', parentDirectory: output, name: '第一次', media: { bg: background, voice },
        recordings: { '1': 'voice' }, sheet: { version: 2, source: { key: 'opening', version: '1' }, operation: 'create',
          productionMode: 'strict', authorizationRefs: [], deliveryChecks: [], shots: [{ key: 'first', fidelity: 'script-cast',
            script: '镜头：开场\n时长：1800ms\n背景：背景\n对白：\n旁白：开始了。' }] } } }).action;
    if (action.kind !== 'submit') throw new Error('missing fixture submission');
    const submit = async (operationId: string, submission: typeof action) => (await run('episode.compile',
      { mode: 'create', sessionId, operationId, action: submission })).data;
    const status = async (operationId: string) => (await run('episode.compile',
      { mode: 'create', sessionId, operationId, action: { kind: 'status' } })).data;
    const settle = (operationId: string) => vi.waitFor(async () => {
      const result = await status(operationId);
      expect(result.status).not.toBe('running');
      return result;
    }, { timeout: 5000 });
    const call = async (name: string, params: object) => (await run(name, { ...params, sessionId })).data;
    await check({ root, output, source, wave, action, submit, status, settle, restart, call, shelf });
  } finally { await stop?.(); shelf.close(); await rm(root, { recursive: true, force: true }); }
}

it('keeps both ends open for full delivery verification and restores the stream idle timeout', async () => {
  await withCompileRecoveryFixture(async ({ root, action, submit, settle }) => {
    const operationId = randomUUID();
    await submit(operationId, action);
    expect(await settle(operationId)).toMatchObject({ status: 'completed' });
    const file = path.join(root, (await readdir(root)).find(name => name.startsWith('desktop-automation-'))!);
    const { data: { sessionId } } = await (await desktopAutomationSocket(file))('session.info');
    const { runDesktopAutomationCli } = createRequire(import.meta.url)('../../scripts/panda-live.cjs');
    const command = { name: 'episode.compile', mode: 'create', operationId, sessionId, action: { kind: 'status' } };
    const input = new PassThrough(), output = new PassThrough();
    let replies = '';
    output.on('data', chunk => { replies += chunk.toString(); });
    const socket = vi.spyOn(Socket.prototype, 'setTimeout');
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      input.end([command, { name: 'session.info' }].map((cmd, i) =>
        JSON.stringify({ id: String(i), command: cmd }) + '\n').join(''));
      await runDesktopAutomationCli(['--session-file', file, 'stream'], output, input);
      expect(replies.trim().split('\n').map(line => JSON.parse(line).result)).toMatchObject([
        { ok: true, data: { status: 'completed', projectRoot: expect.any(String) } }, { ok: true, data: { sessionId } },
      ]);
      const long = socket.mock.calls.findIndex(([ms]) => ms === 121_000);
      expect(long).toBeGreaterThanOrEqual(0);
      expect(socket.mock.calls.some(([ms], i) =>
        i > long && ms === 21_000 && socket.mock.contexts[i] === socket.mock.contexts[long])).toBe(true);
      expect(timers.mock.calls.some(([, ms]) => ms === 123_000)).toBe(true);
    } finally { socket.mockRestore(); timers.mockRestore(); }
  });
});

it('binds explicit media keys and versions to real new IDs without granting rights or guessing by name', async () => {
  await withCompileRecoveryFixture(async ({ action, submit, settle }) => {
    const id = randomUUID(), voiceId = randomUUID();
    const digest = async (key: string) => createHash('sha256').update(await readFile(action.media[key]!)).digest('hex');
    const image = { kind: 'image' as const, assetId: id };
    const references = [{ key: 'bg', kind: 'asset' as const, id, sha256: await digest('bg') },
      { key: 'voice', kind: 'asset' as const, id: voiceId, sha256: await digest('voice') }];
    const first = { ...action.sheet.shots[0]!, references, scene: { background: image } };
    const next = { key: 'next', fidelity: first.fidelity, script: '镜头：后景\n道具：背景', scene: { props: { '0': image } } };
    const sheet = { ...action.sheet, productionMode: 'draft' as const, shots: [first, next] };
    const op = randomUUID();
    await submit(op, { ...action, sheet });
    const delivered = await settle(op);
    expect(delivered).toMatchObject({ status: 'completed', delivery: 'editable-project-with-gaps' });
    const { project } = await new ProjectService().openReadOnly(delivered.projectRoot);
    const mapped = project.assets.find(asset => asset.kind === 'image')!.id;
    const audio = project.assets.find(asset => asset.kind === 'audio')!.id;
    expect(mapped).not.toBe(id);
    expect(project.shots.map(shot => shot.layers.map(layer => layer.source))).toEqual([
      [expect.objectContaining({ assetId: mapped })], [expect.objectContaining({ assetId: mapped })],
    ]);
    expect(project.shots[0]!.audioClips[0]?.assetId).toBe(audio);
    const receipt = JSON.parse(await readFile(delivered.receiptPath, 'utf8'));
    expect(receipt.issues[0].references).toMatchObject([
      { key: 'bg', sourceId: id, assetId: mapped, status: 'authorization-required' },
      { key: 'voice', sourceId: voiceId, assetId: audio, status: 'authorization-required' },
    ]);
    const wrong = randomUUID();
    await submit(wrong, { ...action, name: '版本不符', sheet: { ...sheet, shots: [
      { ...first, references: [{ ...references[0]!, sha256: '0'.repeat(64) }] },
      { ...next, references: [{ ...references[0]!, key: 'absent' }] },
    ] } });
    const partial = await settle(wrong);
    expect(partial).toMatchObject({ status: 'completed', delivery: 'editable-project-with-gaps' });
    expect((await new ProjectService().openReadOnly(partial.projectRoot)).project.shots.map(shot => shot.layers)).toEqual([[], []]);
    const strict = randomUUID();
    await submit(strict, { ...action, name: '授权未知', sheet: { ...sheet, productionMode: 'strict' } });
    expect(await settle(strict)).toMatchObject({ status: 'failed', gaps: { shotKeys: ['first'] } });
  });
});

it('imports an explicitly cast actor from an exact local project and reopens without borrowing its files', async () => {
  await withCompileRecoveryFixture(async ({ action, source, submit, settle, restart, status, output }) => {
    const library = path.join(source, '演员库.pandastage');
    const { project } = await new ProjectService().create(library, { name: '演员库' });
    const png = await readFile(action.media.bg!), assetId = randomUUID();
    const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
    const relativePath = 'assets/actor.png';
    await writeFile(path.join(library, relativePath), png);
    const actors = new CharacterService();
    const first = actors.create({ ...project, assets: [{ id: assetId, name: '原画', relativePath, kind: 'image', mimeType: 'image/png',
      width: png.readUInt32BE(16), height: png.readUInt32BE(20), sha256: digest(png), usage: 'character', keywords: [] }] },
    { name: '甲', expressions: [{ name: '严肃', assetId }, { name: '意外', assetId }] });
    const selected = first.characters[0]!;
    if (selected.mode !== 'single-image') throw Error('Expected an expression.');
    const pair = actors.create(first, { name: '乙', expressions: [{ name: '默认', assetId }] });
    const animation = buildProjectWithAnimation().animations![0]!;
    const gesture = { id: randomUUID(), name: '转头A', animationId: animation.id, placement: { offsetX: 0, offsetY: 0, scale: 1 } };
    const alternateId = randomUUID();
    const restricted = recordPartSourceEvidence({ ...pair,
      animations: [{ ...animation, frames: animation.frames.map(frame => ({ ...frame, assetId, sha256: digest(png) })) }],
      characters: pair.characters.map(c => c.id === selected.id ? { ...c, actions: [
        gesture, { ...gesture, id: alternateId, name: '转头Ａ' },
      ] } : c) }, assetId, digest(png),
      { use: 'external-distribution', decision: 'restricted', basis: '限内部使用' });
    const libraryJson = JSON.stringify(restricted);
    await writeFile(path.join(library, 'project.json'), libraryJson);
    const castSource = { projectRoot: library, projectId: project.id, sha256: digest(libraryJson) };
    const shot = { ...action.sheet.shots[0]!, script: '镜头：接手\n时长：3000ms\n出场：甲\n对白：\n甲：开始了。',
      requirements: [
        { key: 'spoken', kind: 'speech' as const, required: true, detail: '正说', edit: { line: { ordinal: 1 } } },
        { key: 'reply', kind: 'reaction' as const, required: true, detail: '意外',
          edit: { layer: { cast: 0 }, timeMs: 1000, expressionId: selected.expressions[1]!.id } },
        { key: 'turn', kind: 'action' as const, required: true, detail: '转头',
          edit: { layer: { cast: 0 }, startMs: 0, endMs: 500, action: gesture.id } },
      ],
      references: [{ key: 'lead', kind: 'character' as const, id: selected.id },
        { key: 'assembly', kind: 'assembly' as const, id: selected.id, characterId: selected.id }],
      scene: { cast: { '0': { characterId: selected.id, expressionId: selected.defaultExpressionId } } } };
    const actual = { ...action, castSource, media: { voice: action.media.voice! }, sheet: { ...action.sheet, shots: [shot] } };
    const stale = randomUUID();
    await submit(stale, { ...actual, name: '旧版本', castSource: { ...castSource, sha256: '0'.repeat(64) } });
    expect(await settle(stale)).toMatchObject({ status: 'failed' });
    expect(await readdir(output)).toHaveLength(0);
    const ambiguous = randomUUID();
    await submit(ambiguous, { ...actual, name: '重名', sheet: { ...actual.sheet, shots: [{ ...shot,
      requirements: [{ key: 'turn', kind: 'action', required: true, detail: '转头',
        edit: { layer: { cast: 0 }, startMs: 0, endMs: 500, action: { name: '转头A' } } }],
    }] } });
    const failed = { status: 'failed', gaps: { requirements: [{ shotKey: 'first', key: 'turn',
      message: expect.stringContaining('同名'), sourceActionIds: [gesture.id, alternateId] }] } };
    expect(await settle(ambiguous)).toMatchObject(failed);
    await restart();
    expect(await status(ambiguous)).toMatchObject(failed);
    const incompatible = randomUUID();
    await submit(incompatible, { ...actual, name: '心声与正说', sheet: { ...actual.sheet,
      shots: [{ ...shot, performance: { mode: 'thought' } }] } });
    expect(await settle(incompatible)).toMatchObject({ status: 'failed', gaps: { shotIssues: [
      { shotKey: 'first', message: expect.stringContaining('心声') },
    ] } });
    const wrongAssembly = randomUUID();
    await submit(wrongAssembly, { ...actual, name: '错误装配', sheet: { ...actual.sheet, shots: [
      { ...shot, references: [{ key: 'assembly', kind: 'assembly', id: pair.characters[1]!.id, characterId: selected.id }] },
    ] } });
    expect(await settle(wrongAssembly)).toMatchObject({ status: 'failed', gaps: { shotKeys: ['first'] } });
    const id = randomUUID();
    expect(await submit(id, actual)).toMatchObject({ status: 'running' });
    const result = await settle(id);
    expect(result).toMatchObject({ status: 'completed', delivery: 'editable-project' });
    const blocked = JSON.stringify(recordPartSourceEvidence(restricted, assetId, digest(png),
      { use: 'project-use', decision: 'restricted', basis: '该图禁止使用' }));
    await writeFile(path.join(library, 'project.json'), blocked);
    const denied = randomUUID();
    await submit(denied, { ...actual, name: '禁用演员', castSource: { ...castSource, sha256: digest(blocked) } });
    expect(await settle(denied)).toMatchObject({ status: 'failed', gaps: { shotKeys: ['first'] } });
    expect(await readdir(output)).toEqual([path.basename(result.projectRoot)]);
    await rename(library, library + '.offline');
    const reopened = (await new ProjectService().openReadOnly(result.projectRoot)).project;
    expect(reopened.characters.map(item => item.name)).toEqual(['甲']);
    const actor = reopened.characters[0]!;
    expect(actor.id).not.toBe(selected.id);
    if (actor.mode !== 'single-image') throw Error('Expected a copied expression.');
    expect(actor.defaultExpressionId).not.toBe(selected.defaultExpressionId);
    expect(reopened.shots[0]!.timelineEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'expression', expressionId: actor.expressions.find(e => e.name === '意外')!.id }),
      expect.objectContaining({ type: 'character-action', actionId: actor.actions!.find(a => a.name === '转头A')!.id }),
    ]));
    expect(reopened.shots[0]!.layers[0]!.source).toMatchObject({ characterId: actor.id, expressionId: actor.defaultExpressionId });
    const image = reopened.assets.find(asset => asset.kind === 'image')!;
    expect(image.id).not.toBe(assetId);
    expect(readImageSourceEvidence(reopened, image.id, 'external-distribution').status).toBe('restricted');
    expect(readImageSourceEvidence(reopened, image.id, 'project-use').status).toBe('unknown');
    expect(await readFile(path.join(result.projectRoot, image.relativePath))).toEqual(png);
    const receipt = JSON.parse(await readFile(result.receiptPath, 'utf8'));
    expect(receipt.cast).toMatchObject([{ sourceId: selected.id, characterId: actor.id }]);
    expect(receipt.issues[0].references[1]).toMatchObject({ key: 'assembly', status: 'resolved', binding: 'candidate-bound',
      sourceId: selected.id, assemblyId: actor.id });
    expect(JSON.stringify(receipt)).not.toContain(library);
    await restart();
    expect(await submit(id, actual)).toMatchObject({ status: 'completed', projectId: reopened.id });
    await rm(path.join(result.projectRoot, image.relativePath));
    await restart();
    expect(await status(id)).toMatchObject({ status: 'completed', delivery: 'editable-project-with-gaps',
      gaps: { shotKeys: ['first'], failedMedia: [expect.objectContaining({ code: 'ASSET_CANVAS_IMAGE_SOURCE_MISSING' })] } });
  });
}, 15000);

it('rechecks the selected actor subfolder after reading through an authorized directory alias', async () => {
  await withCompileRecoveryFixture(async ({ action, source, submit, settle, output, shelf }) => {
    const root = path.join(source, '角色.pandastage');
    const { project } = await new ProjectService().create(root, { name: '角色' });
    const shared = path.join(root, 'assets', 'shared'), group = path.join(root, 'assets', 'team');
    await mkdir(shared); await mkdir(group); await symlink(shared, path.join(group, 'alias'), 'junction');
    const png = await readFile(action.media.bg!), assetId = randomUUID();
    await writeFile(path.join(shared, 'actor.png'), png);
    const actorProject = new CharacterService().create({ ...project, assets: [{ id: assetId, name: '原画',
      relativePath: 'assets/team/alias/actor.png', kind: 'image', mimeType: 'image/png',
      width: png.readUInt32BE(16), height: png.readUInt32BE(20), usage: 'character', keywords: [],
      sha256: createHash('sha256').update(png).digest('hex') }] },
    { name: '甲', expressions: [{ name: '默认', assetId }] });
    const data = JSON.stringify(actorProject), characterId = actorProject.characters[0]!.id;
    await writeFile(path.join(root, 'project.json'), data);
    const shot = { ...action.sheet.shots[0]!, script: '镜头：接手\n出场：甲', scene: { cast: { '0': { characterId } } } };
    const actual = { ...action, media: {}, recordings: {}, sheet: { ...action.sheet, shots: [shot] },
      castSource: { projectRoot: root, projectId: project.id, sha256: createHash('sha256').update(data).digest('hex') } };
    const inspect = MediaInspectionService.prototype.inspect;
    let revoked = false;
    const probe = vi.spyOn(MediaInspectionService.prototype, 'inspect').mockImplementationOnce(async function (
      this: MediaInspectionService, ...args) {
      const result = await inspect.apply(this, args);
      const outside = path.join(path.dirname(source), 'outside');
      await mkdir(outside);
      await shelf.setAgentAccess(outside, { level: 3 });
      await rename(path.join(group, 'alias'), path.join(group, 'old'));
      await symlink(outside, path.join(group, 'alias'), 'junction');
      revoked = true;
      return result;
    });
    try {
      const id = randomUUID();
      await submit(id, actual);
      const delivered = await settle(id);
      expect(revoked, JSON.stringify(delivered)).toBe(true);
      expect(delivered).toMatchObject({ status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4' });
      expect(await readdir(output)).toHaveLength(0);
    } finally { probe.mockRestore(); }
    await rename(path.join(root, 'assets'), path.join(root, 'assets.offline'));
    const draft = randomUUID();
    await submit(draft, { ...actual, name: '缺图演员', media: { voice: action.media.voice! }, recordings: action.recordings,
      sheet: { ...actual.sheet, productionMode: 'draft', shots: [{ ...shot, script: shot.script + '\n对白：\n旁白：继续。' }] } });
    const result = await settle(draft);
    expect(result).toMatchObject({ status: 'completed', delivery: 'editable-project-with-gaps', gaps: { shotKeys: ['first'] } });
    const saved = (await new ProjectService().openReadOnly(result.projectRoot)).project;
    expect(saved.characters).toHaveLength(0);
    expect(saved.shots[0]!.dialogues[0]).toMatchObject({ text: '继续。', audioClipId: saved.shots[0]!.audioClips[0]!.id });

    // A missing actor may leave its own line unscheduled, never a later narrator.
    const narrator = path.join(source, '接下来.wav');
    const narratorBytes = await readFile('tests/fixtures/assets/熊猫 声音.wav');
    await writeFile(narrator, narratorBytes);
    const spoken = { ...actual, name: '缺图对白', media: { voice: action.media.voice!, narrator },
      recordings: { '1': 'voice', '2': 'narrator' },
      sheet: { ...actual.sheet, shots: [
        { ...shot, script: shot.script + '\n对白：\n甲：留步。' },
        { ...action.sheet.shots[0]!, key: 'next', script: '镜头：继续\n对白：\n旁白：接下来。' },
      ] } };
    const rejected = randomUUID();
    await submit(rejected, spoken);
    expect(await settle(rejected)).toMatchObject({ status: 'failed',
      gaps: { shotKeys: ['first'] }, preparedMedia: [{ key: 'voice', kind: 'audio' }, { key: 'narrator', kind: 'audio' }] });
    const partial = randomUUID();
    await submit(partial, { ...spoken, sheet: { ...spoken.sheet, productionMode: 'draft' } });
    const partialResult = await settle(partial);
    expect(partialResult).toMatchObject({ status: 'completed', delivery: 'editable-project-with-gaps',
      gaps: { shotKeys: ['first'] } });
    const reopened = (await new ProjectService().openReadOnly(partialResult.projectRoot)).project;
    const next = reopened.shots.find(item => item.dialogues.some(line => line.text === '接下来。'))!;
    expect(next.audioClips).toHaveLength(1);
    expect(next.dialogues[0]?.audioClipId).toBe(next.audioClips[0]?.id);
    const bound = reopened.assets.find(asset => asset.id === next.audioClips[0]!.assetId)!;
    expect(await readFile(path.join(partialResult.projectRoot, bound.relativePath))).toEqual(narratorBytes);
    expect(reopened.shots.flatMap(item => item.audioClips)).toHaveLength(1);
  });
});

it('checks a shared source directory on each guard without rescanning every sibling during each read', async () => {
  await withCompileRecoveryFixture(async ({ action, source, submit, settle, shelf }) => {
    const permission = vi.spyOn(shelf, 'canOperateLexical');
    try {
      const id = randomUUID();
      await submit(id, { ...action, media: { ...action.media, second: action.media.bg! } });
      const result = await settle(id);
      expect(result.status).toBe('completed');
      const receipt = JSON.parse(await readFile(result.receiptPath, 'utf8'));
      expect(receipt.media.map((item: { key: string }) => item.key)).toEqual(['bg', 'voice', 'second']);
      expect(receipt.media[2].assetId).toBe(receipt.media[0].assetId);
      const scopes = permission.mock.calls.filter(([file, level, , subtree]) => file === source && level === 4 && subtree);
      const individual = permission.mock.calls.filter(([file]) => file === action.media.voice);
      expect(individual.length).toBeGreaterThan(0);
      expect(scopes.length).toBeGreaterThan(individual.length);
    } finally { permission.mockRestore(); }
  });
});

it('falls back to allowed siblings when the same directory contains a restricted file', async () => {
  await withCompileRecoveryFixture(async ({ action, source, output, wave, submit, settle, shelf }) => {
    await shelf.setAgentAccess(source, { level: 5 });
    // A restricted directory has been replaced by a file at its exact name.
    const restricted = path.join(source, 'private.wav');
    await mkdir(restricted);
    await shelf.setAgentAccess(restricted, { level: 3 });
    await rename(restricted, path.join(source, 'old'));
    await writeFile(restricted, wave);
    // setAgentAccess stores the physical directory. On Windows, TEMP may
    // still use its 8.3 alias. Check both spellings without opening the leaf
    // during the lexical checks, and submit the original input unchanged.
    const directory = await fsPromises.realpath(source);
    expect(shelf.canOperateLexical(directory, 4, undefined, true)).toBe(false);
    expect(shelf.canOperateLexical(path.join(directory, 'private.wav'), 4)).toBe(false);
    expect(shelf.canOperate(source, 4, undefined, true)).toBe(false);
    expect(shelf.canOperate(restricted, 4)).toBe(false);
    const allowed = randomUUID();
    await submit(allowed, action);
    expect(await settle(allowed)).toMatchObject({ status: 'completed' });
    const denied = randomUUID();
    await submit(denied, { ...action, name: '受限', media: { ...action.media, voice: restricted } });
    expect(await settle(denied)).toMatchObject({ status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4' });
    expect(await readdir(output)).toEqual([action.name + '.pandastage']);
  });
});

it.each(['downgrade', 'project-only', 'retarget'])('rechecks a prepared source after a child permission or path change: %s', async change => {
  await withCompileRecoveryFixture(async ({ root, source, output, action, wave, submit, settle, shelf }) => {
    await shelf.setAgentAccess(source, { level: 5 });
    const child = path.join(source, 'voices'), blocked = path.join(root, 'blocked');
    const alias = path.join(root, 'selected');
    await mkdir(child); await mkdir(blocked);
    await writeFile(path.join(child, 'line.wav'), wave);
    await writeFile(path.join(blocked, 'line.wav'), wave);
    await shelf.setAgentAccess(blocked, { level: 3 });
    if (change === 'retarget') await symlink(child, alias, 'junction');
    const voice = path.join(change === 'retarget' ? alias : child, 'line.wav');
    const original = AssetImportService.prototype.importCandidates;
    const importing = vi.spyOn(AssetImportService.prototype, 'importCandidates').mockImplementationOnce(async function (this: AssetImportService, ...args) {
      if (change === 'retarget') {
        await rm(alias, { force: true });
        await symlink(blocked, alias, 'junction');
      } else {
        await shelf.setAgentAccess(child, change === 'project-only' ? { level: 4, projectId: randomUUID() } : { level: 3 });
      }
      return original.apply(this, args);
    });
    try {
      const id = randomUUID();
      await submit(id, { ...action, media: { ...action.media, voice } });
      expect(await settle(id)).toMatchObject({ status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4' });
      expect(importing).toHaveBeenCalledOnce();
      expect(shelf.canOperateLexical(action.media.bg!, 4)).toBe(true);
      expect(await readdir(output)).toEqual([]);
    } finally { importing.mockRestore(); }
  });
});

it('recovers a full 512-source preparation at the same limit used for submission', async () => {
  await withCompileRecoveryFixture(async ({ root, action, output }) => {
    const operationId = randomUUID(), hash = 'a'.repeat(64);
    const preparedMedia = Array.from({ length: 512 }, (_, i) => ({
      key: 'voice' + i, kind: 'audio' as const, sha256: createHash('sha256').update(String(i)).digest('hex'), durationMs: 1000 + i,
    }));
    const media = Object.fromEntries(preparedMedia.map(item => [item.key, action.media.voice!]));
    const recordings = Object.fromEntries(preparedMedia.map((item, i) => [i + 1, item.key]));
    const command = { name: 'episode.compile', mode: 'create', sessionId: randomUUID(), operationId,
      action: { ...action, media, recordings, castSource: { projectRoot: root, projectId: randomUUID(), sha256: hash },
        reusePreparationOperationId: randomUUID() } };
    expect(EpisodeCompileCreateCommand.safeParse(command).success).toBe(true);
    expect(EpisodeCompileCreateCommand.safeParse({ ...command, action: { ...command.action,
      media: { ...media, extra: action.media.voice } } }).success).toBe(false);
    const store = createProductionRecoveryStore(root).episodeCompile;
    await store.reserve({ version: 1, operationId, hash, destination: output, kind: 'compile' });
    await store.retainRejected(operationId, hash, output, { preparedMedia, gaps: { missingRecordings: [], pendingMouthAnalysis: [18], shotKeys: ['first'] } });
    const reopened = await createProductionRecoveryStore(root).episodeCompile.read(operationId);
    expect(reopened?.rejected?.preparedMedia).toEqual(preparedMedia);
    expect(reopened?.rejected?.gaps.pendingMouthAnalysis).toEqual([18]);
    const longId = randomUUID();
    await store.reserve({ version: 1, operationId: longId, hash, destination: output, kind: 'compile' });
    const shotKeys = Array.from({ length: 31 }, (_, i) => ('s' + i).padEnd(64, 'a'));
    const requirements = shotKeys.flatMap(shotKey => Array.from({ length: 128 }, (_, i) =>
      ({ shotKey, key: 'r' + i, message: '需指定结构化 edit；已保留原文。' })));
    await store.retainRejected(longId, hash, output, { preparedMedia, gaps: { missingRecordings: [], shotKeys, requirements } });
    const retained = (await createProductionRecoveryStore(root).episodeCompile.read(longId))!.rejected!;
    expect(retained.preparedMedia).toEqual(preparedMedia);
    expect(retained.gaps.shotKeys).toEqual(shotKeys);
    expect(retained.gaps.requirements?.[0]).toEqual(requirements[0]);
    expect(retained.gaps.omittedDetails! + retained.gaps.requirements!.length).toBe(requirements.length);
  });
});

it('recalls a strict rejection and reuses only measured recordings of the exact version after restart', async () => {
  await withCompileRecoveryFixture(async ({ source, action, submit, settle, restart, status, output }) => {
    const voice = path.join(source, '旁白.mp3'), bytes = await readFile('tests/fixtures/assets/熊猫 声音.mp3');
    const media = { ...action.media, voice };
    await writeFile(voice, bytes);
    const probe = vi.spyOn(FFmpegAdapter.prototype, 'probeAudioFile');
    try {
      const original = randomUUID(), strict = { ...action, media, recordings: {} };
      await submit(original, strict);
      const failed = await settle(original);
      expect(failed).toMatchObject({ status: 'failed', gaps: { missingRecordings: [1] }, preparedMedia: [
        { key: 'bg', kind: 'image' },
        { key: 'voice', kind: 'audio', sha256: createHash('sha256').update(bytes).digest('hex'), durationMs: expect.any(Number) },
      ] });
      expect(JSON.stringify(failed)).not.toContain('assetId');
      expect(probe).toHaveBeenCalledOnce();
      expect(await status(original)).toMatchObject(failed);
      expect(await submit(original, strict)).toMatchObject(failed);
      expect(await readdir(output)).toHaveLength(0);
      await restart();
      expect(await status(original)).toMatchObject(failed);
      const fixed = { ...action, media, reusePreparationOperationId: original };
      const next = randomUUID();
      await submit(next, fixed);
      const saved = await settle(next);
      expect(saved).toMatchObject({ status: 'completed', delivery: 'editable-project' });
      expect(probe).toHaveBeenCalledOnce();
      const receipt = JSON.parse(await readFile(saved.receiptPath, 'utf8'));
      expect(receipt.media[1]).toMatchObject({ key: 'voice', durationSourceOperationId: original });
      await restart();
      // The corrected job now occupies the original intended name.
      expect(await status(original)).toMatchObject(failed);
      await writeFile(voice, Buffer.concat([bytes, Buffer.alloc(1)]));
      const changed = randomUUID();
      await submit(changed, { ...fixed, name: '新录音' });
      const second = await settle(changed);
      expect(second.status).toBe('completed');
      expect(probe).toHaveBeenCalledTimes(2);
      const updated = JSON.parse(await readFile(second.receiptPath, 'utf8'));
      expect(updated.media[1]).not.toHaveProperty('durationSourceOperationId');
      expect(updated.media[1].sha256).not.toBe(receipt.media[1].sha256);
    } finally { probe.mockRestore(); }
  });
}, 15000);

it('identifies a failed performance on the correct shot in both rejected and draft receipts', async () => {
  await withCompileRecoveryFixture(async ({ action, submit, settle, restart, status }) => {
    const shot = action.sheet.shots[0]!;
    const sheet = { ...action.sheet, shots: [{ ...shot, script: shot.script + '\n表演：\n1｜瞬移' }] };
    const id = randomUUID();
    await submit(id, { ...action, sheet });
    const gaps = { missingRecordings: [], shotKeys: [shot.key] };
    expect(await settle(id)).toMatchObject({ status: 'failed', gaps });
    await restart();
    expect(await status(id)).toMatchObject({ status: 'failed', gaps });
    const draft = randomUUID();
    await submit(draft, { ...action, sheet: { ...sheet, productionMode: 'draft' } });
    const saved = await settle(draft);
    expect(saved).toMatchObject({ status: 'completed', delivery: 'editable-project-with-gaps', gaps });
    expect(JSON.parse(await readFile(saved.receiptPath, 'utf8')).issues).toMatchObject([
      { key: shot.key, performances: [{ directiveId: expect.any(String), status: 'issue' }] },
    ]);
  });
});

it('rechecks read access before returning a rejected receipt through cancel', async () => {
  await withCompileRecoveryFixture(async ({ output, action, submit, settle, restart, call, shelf }) => {
    const id = randomUUID();
    await submit(id, { ...action, recordings: {} });
    expect(await settle(id)).toMatchObject({ status: 'failed', preparedMedia: expect.any(Array) });
    await shelf.setAgentAccess(output, { level: 5, projectId: randomUUID() });
    const cancel = () => call('episode.compile', { mode: 'create', operationId: id, action: { kind: 'cancel' } });
    const denied = { status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4' };
    const live = await cancel();
    expect(live).toMatchObject(denied);
    expect(live).not.toHaveProperty('preparedMedia');
    await restart();
    expect(await cancel()).toMatchObject(denied);
  });
});

it('identifies unverified global checks on a strict sheet even when every shot is ready', async () => {
  await withCompileRecoveryFixture(async ({ action, submit, settle, restart, status, output }) => {
    const strict = { ...action, sheet: { ...action.sheet, authorizationRefs: ['待核授权'], deliveryChecks: ['逐帧', '声画同步'] } };
    const id = randomUUID();
    await submit(id, strict);
    const gaps = { missingRecordings: [], shotKeys: [], unverifiedAuthorizationRefs: [1], pendingDeliveryChecks: [1, 2] };
    expect(await settle(id)).toMatchObject({ status: 'failed', gaps });
    await restart();
    const prior = await status(id);
    expect(prior).toMatchObject({ status: 'failed', gaps });
    expect(JSON.stringify(prior)).not.toContain('待核授权');
    expect(await readdir(output)).toHaveLength(0);
    const next = randomUUID();
    await submit(next, { ...strict, sheet: { ...strict.sheet, productionMode: 'draft' } });
    expect(await settle(next)).toMatchObject({ status: 'completed', delivery: 'editable-project-with-gaps', gaps });
    await restart();
    expect(await status(next)).toMatchObject({ status: 'completed', delivery: 'editable-project-with-gaps', gaps });
  });
});

it('requires read permission on the preparation record even for an allowed new output', async () => {
  await withCompileRecoveryFixture(async ({ root, output, action, submit, settle, restart, status, shelf }) => {
    const original = randomUUID(), next = randomUUID(), target = path.join(root, 'second');
    await mkdir(target);
    await submit(original, { ...action, recordings: {} });
    expect(await settle(original)).toMatchObject({ status: 'failed', preparedMedia: expect.any(Array) });
    await restart();
    await shelf.setAgentAccess(output, { level: 3 });
    await shelf.setAgentAccess(target, { level: 5 });
    expect(await status(original)).toMatchObject({ status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4' });
    await submit(next, { ...action, parentDirectory: target, reusePreparationOperationId: original });
    const denied = await settle(next);
    expect(denied).toMatchObject({ status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4' });
    expect(denied).not.toHaveProperty('preparedMedia');
    expect(await readdir(target)).toHaveLength(0);
  });
});

it('keeps a compile operation bound to its original delivery after a service restart', async () => {
  await withCompileRecoveryFixture(async ({ output, action, submit, settle, status, restart, shelf }) => {
    const id = randomUUID();
    expect(await submit(id, action)).toMatchObject({ status: 'running' });
    const original = await settle(id);
    expect(original).toMatchObject({ status: 'completed' });
    await restart();
    expect(await submit(id, { ...action, name: '第二次' })).toMatchObject({ status: 'conflict' });
    expect(await status(id)).toMatchObject({ status: 'completed', projectRoot: original.projectRoot, projectId: original.projectId });
    expect(await readdir(output)).toEqual(['第一次.pandastage']);
    await shelf.setAgentAccess(output, { level: 3 });
    expect(await status(id)).toMatchObject({ status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4' });
    expect(JSON.stringify(await status(id))).not.toContain(original.projectRoot);
    await shelf.setAgentAccess(output, { level: 5 });
    await rename(original.projectRoot, path.join(output, '保留旧件'));
    await restart();
    expect(await submit(id, action)).toMatchObject({ status: 'unknown' });
    expect(await readdir(output)).toEqual(['保留旧件']);
  });
});

it('rechecks missing or replaced owned recording bytes without modifying the editable delivered project', async () => {
  await withCompileRecoveryFixture(async ({ wave, action, submit, settle, status, restart }) => {
    const id = randomUUID();
    await submit(id, action);
    const original = await settle(id);
    expect(original).toMatchObject({ status: 'completed' });
    const project = (await new ProjectService().openReadOnly(original.projectRoot)).project;
    const shot = project.shots[0]!;
    const line = shot.dialogues[0]!;
    const asset = project.assets.find(asset => asset.id === shot.audioClips.find(clip => clip.id === line.audioClipId)?.assetId)!;
    const file = path.join(original.projectRoot, asset.relativePath);
    const before = await readFile(path.join(original.projectRoot, 'project.json'));
    await rename(file, file + '.backup');
    expect(await status(id)).toMatchObject({ delivery: 'editable-project-with-gaps', gaps: { missingRecordings: [1] } });
    await restart();
    expect(await submit(id, action)).toMatchObject({ status: 'completed', delivery: 'editable-project-with-gaps',
      gaps: { missingRecordings: [1], recordingIssues: [ { ordinal: 1, shotId: shot.id, dialogueId: line.id, audioAssetId: asset.id, reason: 'missing' } ] } });
    const wrong = Buffer.from(wave); wrong[wrong.length - 1] = 1;
    await writeFile(file, wrong);
    expect(await status(id)).toMatchObject({ status: 'completed', delivery: 'editable-project-with-gaps',
      gaps: { missingRecordings: [1], recordingIssues: [ { ordinal: 1, reason: 'changed-or-unavailable' } ] } });
    await writeFile(file, wave);
    expect(await status(id)).toMatchObject({ status: 'completed', delivery: 'editable-project' });
    expect(await readFile(path.join(original.projectRoot, 'project.json'))).toEqual(before);
  });
});

it('keeps usable draft media with exact key mapping when an authorized spare image is malformed', async () => {
  await withCompileRecoveryFixture(async ({ source, output, action, submit, settle, restart, status }) => {
    const invalid = path.join(source, '备用.png');
    await writeFile(invalid, 'not a PNG');
    const id = randomUUID();
    const draftAction = { ...action, media: { bad: invalid, ...action.media },
      sheet: { ...action.sheet, productionMode: 'draft' as const } };
    await submit(id, draftAction);
    const draft = await settle(id);
    expect(draft, JSON.stringify(draft)).toMatchObject({ status: 'completed', delivery: 'editable-project-with-gaps',
      gaps: { missingRecordings: [], failedMedia: [{ key: 'bad', sourceName: '备用.png' }] } });
    const project = (await new ProjectService().openReadOnly(draft.projectRoot)).project;
    expect(project.shots[0]!.backgroundLayerId).toBeTruthy();
    expect(project.shots[0]!.dialogues[0]!.audioClipId).toBeTruthy();
    const receipt = JSON.parse(await readFile(draft.receiptPath, 'utf8'));
    expect(receipt.media).toEqual(expect.arrayContaining([{ key: 'bad', sourceName: '备用.png', importStatus: 'rejected', code: expect.any(String) },
      expect.objectContaining({ key: 'bg', kind: 'image' }), expect.objectContaining({ key: 'voice', kind: 'audio' })]));
    await restart();
    expect(await status(id)).toMatchObject({ delivery: 'editable-project-with-gaps', gaps: draft.gaps });
    const strict = randomUUID();
    await submit(strict, { ...draftAction, name: '严格', recordings: { '1': 'bad' }, sheet: { ...action.sheet, productionMode: 'strict' } });
    expect(await settle(strict)).toMatchObject({ status: 'failed', gaps: { missingRecordings: [1], failedMedia: [{ key: 'bad' }] } });
    expect(await readdir(output)).not.toContain('严格.pandastage');
  });
});

it('recovers an existing draft and its original missing recording ordinals with the exterior source offline', async () => {
  await withCompileRecoveryFixture(async ({ root, source, output, action, submit, settle, status, restart, shelf }) => {
    const id = randomUUID();
    const draft = { ...action, recordings: {}, sheet: { ...action.sheet, productionMode: 'draft' as const } };
    await submit(id, draft);
    const original = await settle(id);
    expect(original).toMatchObject({ status: 'completed', gaps: { missingRecordings: [1] } });
    await rename(source, path.join(root, 'offline'));
    await shelf.setAgentAccess(output, { level: 4 });
    await restart();
    expect(await submit(id, draft)).toMatchObject({ status: 'completed', projectId: original.projectId, gaps: { missingRecordings: [1] } });
    expect(await status(id)).toMatchObject({ status: 'completed', projectId: original.projectId, gaps: { missingRecordings: [1] } });
    await shelf.setAgentAccess(output, { level: 5 });
    const newId = randomUUID();
    await submit(newId, { ...draft, name: '新作' });
    expect(await settle(newId)).toMatchObject({ status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4' });
  });
});

it('never binds a compile admission to one alias target and writes to another', async () => {
  await withCompileRecoveryFixture(async ({ root, output, action, submit, settle }) => {
    const otherOutput = path.join(root, 'second-output'), alias = path.join(root, 'output-alias-at-admission');
    await mkdir(otherOutput);
    await symlink(output, alias, 'junction');
    const id = randomUUID();
    const actualNative = realpathSync.native;
    let retargeted = false;
    const resolve = vi.spyOn(realpathSync, 'native').mockImplementation((...args) => {
      const result = actualNative(...args);
      if (!retargeted && path.resolve(String(args[0])) === alias) {
        retargeted = true;
        rmSync(alias, { force: true });
        symlinkSync(otherOutput, alias, 'junction');
      }
      return result;
    });
    try {
      const response = await submit(id, { ...action, parentDirectory: alias });
      const current = response.status === 'running' ? await settle(id) : response;
      expect(retargeted).toBe(true);
      expect(current).toMatchObject({ status: 'failed' });
      expect(await readdir(output)).toEqual([]);
      expect(await readdir(otherOutput)).toEqual([]);
      expect(await createProductionRecoveryStore(root).episodeCompile.read(id)).toBeNull();
    } finally { resolve.mockRestore(); await rm(alias, { force: true }); }
  });
});

it('does not admit a competing legacy production while compile identity is being committed', async () => {
  await withCompileRecoveryFixture(async ({ root, source, output, action, submit, settle, call }) => {
    const legacyOutput = path.join(root, 'legacy-output');
    await mkdir(legacyOutput);
    const id = randomUUID();
    const { link: actualLink, realpath: actualRealpath } = await vi.importActual<typeof fsPromises>('node:fs/promises');
    let linkEntered = false, releaseLink!: () => void, releaseLegacy!: () => void;
    const linkGate = new Promise<void>(resolve => { releaseLink = resolve; });
    const legacyGate = new Promise<void>(resolve => { releaseLegacy = resolve; });
    const linkProbe = vi.spyOn(fsPromises, 'link').mockImplementation(async (...args) => {
      if (String(args[1]).endsWith(path.join('episode-compile', id + '.json'))) {
        linkEntered = true;
        await linkGate;
      }
      return actualLink(...args);
    });
    // In the RED case the legacy owner attempts to start. Keep it at its
    // original root read and never run a real external speech provider.
    const legacyProbe = vi.spyOn(fsPromises, 'realpath').mockImplementation(async (...args) => {
      if (String(args[0]) === legacyOutput) {
        await legacyGate;
        throw Error('legacy test intentionally stops before speech');
      }
      return actualRealpath(...args);
    });
    const pending = submit(id, action);
    try {
      await vi.waitFor(() => expect(linkEntered).toBe(true));
      const legacyId = randomUUID();
      const competing = await call('episode.produce', { operationId: legacyId, action: { kind: 'submit',
        parentDirectory: legacyOutput, sheet: { version: 1, name: '其他工程', voice: '测试', faceLibraryPath: path.join(source, 'unused.fla'),
          cast: [{ role: 'actor', name: '角色', sourcePath: path.join(source, 'unused.fla'), poses: { idle: 'idle' } }],
          media: { bg: path.join(source, '背景.png') }, shots: [{ id: 'first', title: '镜头', text: '台词', speaker: 'actor',
            voice: { rate: 0, pitch: 0 }, pauseMs: 0, background: 'bg', actors: [], camera: [{ at: 0, zoom: 1, x: 0, y: 0 }] }] } } });
      releaseLink();
      const admitted = await pending;
      expect(competing).toMatchObject({ status: 'busy' });
      expect(admitted).toMatchObject({ status: 'running' });
      expect(await settle(id)).toMatchObject({ status: 'completed' });
      expect(await readdir(output)).toEqual(['第一次.pandastage']);
      expect(await readdir(legacyOutput)).toEqual([]);
    } finally {
      releaseLink(); releaseLegacy();
      await pending.catch(() => undefined);
      linkProbe.mockRestore(); legacyProbe.mockRestore();
    }
  });
});

it('keeps a known undispatched admission available for explicit same-operation retry after grant restoration', async () => {
  await withCompileRecoveryFixture(async ({ output, root, action, submit, settle, status, shelf }) => {
    const id = randomUUID();
    const { link: actualLink } = await vi.importActual<typeof fsPromises>('node:fs/promises');
    let revoked = false;
    const probe = vi.spyOn(fsPromises, 'link').mockImplementation(async (...args) => {
      await actualLink(...args);
      if (!revoked && String(args[1]).endsWith(path.join('episode-compile', id + '.json'))) {
        revoked = true;
        await shelf.setAgentAccess(output, { level: 4 });
      }
    });
    try {
      expect(await submit(id, action)).toMatchObject({ status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L5' });
      expect(revoked).toBe(true);
      expect(await readdir(output)).toEqual([]);
      expect(await createProductionRecoveryStore(root).episodeCompile.read(id)).toMatchObject({ operationId: id });
      expect(await status(id)).toMatchObject({ status: 'failed' });
      await shelf.setAgentAccess(output, { level: 5 });
      expect(await submit(id, { ...action, name: '改名' })).toMatchObject({ status: 'conflict' });
      expect(await submit(id, action)).toMatchObject({ status: 'running' });
      expect(await settle(id)).toMatchObject({ status: 'completed' });
      expect(await readdir(output)).toEqual(['第一次.pandastage']);
    } finally { probe.mockRestore(); }
  });
});

it('retains the original parent pin through durable reservation and never redirects a retry', async () => {
  await withCompileRecoveryFixture(async ({ root, output, action, submit, settle }) => {
    const otherOutput = path.join(root, 'second-output'), alias = path.join(root, 'output-alias-before-dispatch');
    await mkdir(otherOutput);
    await symlink(output, alias, 'junction');
    const id = randomUUID(), submission = { ...action, parentDirectory: alias };
    const { link: actualLink } = await vi.importActual<typeof fsPromises>('node:fs/promises');
    let retargeted = false;
    const probe = vi.spyOn(fsPromises, 'link').mockImplementation(async (...args) => {
      await actualLink(...args);
      if (!retargeted && String(args[1]).endsWith(path.join('episode-compile', id + '.json'))) {
        retargeted = true;
        await rm(alias, { force: true });
        await symlink(otherOutput, alias, 'junction');
      }
    });
    try {
      expect(await submit(id, submission)).toMatchObject({ status: 'failed' });
      expect(retargeted).toBe(true);
      expect(await readdir(output)).toEqual([]);
      expect(await readdir(otherOutput)).toEqual([]);
      expect(await submit(id, submission)).toMatchObject({ status: 'failed' });
      expect(await readdir(otherOutput)).toEqual([]);
      await rm(alias, { force: true });
      await symlink(output, alias, 'junction');
      expect(await submit(id, submission)).toMatchObject({ status: 'running' });
      expect(await settle(id)).toMatchObject({ status: 'completed' });
      expect(await readdir(output)).toEqual(['第一次.pandastage']);
      expect(await readdir(otherOutput)).toEqual([]);
    } finally { probe.mockRestore(); await rm(alias, { force: true }); }
  });
});

function unavailableLegacySubmission(source: string, output: string) {
  // The missing source parent makes the RED path stop before local speech.
  const unavailable = path.join(source, 'unavailable', 'unused.fla');
  return { kind: 'submit', parentDirectory: output, sheet: { version: 1, name: '其他工程', voice: '测试',
    faceLibraryPath: unavailable, cast: [{ role: 'actor', name: '角色', sourcePath: unavailable, poses: { idle: 'idle' } }],
    media: { bg: path.join(source, '背景.png') }, shots: [{ id: 'first', title: '镜头', text: '台词', speaker: 'actor',
      voice: { rate: 0, pitch: 0 }, pauseMs: 0, background: 'bg', actors: [], camera: [{ at: 0, zoom: 1, x: 0, y: 0 }] }] } };
}

it('holds the common production admission before the durable compile identity lookup', async () => {
  await withCompileRecoveryFixture(async ({ root, source, output, action, submit, settle, call, restart }) => {
    const legacyOutput = path.join(root, 'legacy-output');
    await mkdir(legacyOutput);
    const prior = randomUUID();
    await submit(prior, { ...action, name: '已交付', parentDirectory: legacyOutput });
    expect(await settle(prior)).toMatchObject({ status: 'completed' });
    await restart();
    const id = randomUUID();
    const { stat: actualStat } = await vi.importActual<typeof fsPromises>('node:fs/promises');
    let entered = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const probe = vi.spyOn(fsPromises, 'stat').mockImplementation(async (...args) => {
      if (String(args[0]).endsWith(path.join('episode-compile', id + '.json'))) {
        entered = true;
        await gate;
      }
      return actualStat(...args);
    });
    const pending = submit(id, action);
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      const conflict = await call('episode.produce', { operationId: prior, action: unavailableLegacySubmission(source, legacyOutput) });
      const competing = await call('episode.produce', { operationId: id, action: unavailableLegacySubmission(source, legacyOutput) });
      if (competing.status === 'running') {
        // RED: the stale compile capture can miss an already-settled legacy
        // operation, even when it checks for running jobs after the read.
        await vi.waitFor(async () => expect(await call('episode.produce', { operationId: id, action: { kind: 'status' } }))
          .toMatchObject({ status: 'failed' }));
      }
      release();
      const admitted = await pending;
      expect(competing).toMatchObject({ status: 'busy' });
      expect(admitted).toMatchObject({ status: 'running' });
      expect(await settle(id)).toMatchObject({ status: 'completed' });
      expect(await readdir(output)).toEqual(['第一次.pandastage']);
      expect(await readdir(legacyOutput)).toEqual(['已交付.pandastage']);
      expect(conflict).toMatchObject({ status: 'conflict' });
    } finally { release(); await pending.catch(() => undefined); probe.mockRestore(); }
  });
});

it('does not allow a legacy submit to claim a previously admitted compile identity after restart', async () => {
  await withCompileRecoveryFixture(async ({ root, source, output, action, submit, settle, status, restart, call }) => {
    const id = randomUUID();
    const legacyOutput = path.join(root, 'legacy-output');
    await mkdir(legacyOutput);
    expect(await submit(id, action)).toMatchObject({ status: 'running' });
    const original = await settle(id);
    expect(original).toMatchObject({ status: 'completed' });
    await restart();
    const compete = () => call('episode.produce', { operationId: id, action: unavailableLegacySubmission(source, legacyOutput) });
    const { open } = await vi.importActual<typeof fsPromises>('node:fs/promises');
    let duringRead: CompileFixtureResult | undefined;
    const probe = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      if (String(args[0]) === original.receiptPath && args[1] === 'r') duringRead = await compete();
      return open(...args);
    });
    try {
      expect(await submit(id, action)).toMatchObject({ status: 'completed', projectId: original.projectId });
      expect(duringRead).toMatchObject({ status: 'conflict' });
    } finally { probe.mockRestore(); }
    const competing = await compete();
    expect(competing).toMatchObject({ status: 'conflict' });
    expect(JSON.stringify(competing)).not.toContain(original.projectRoot);
    expect(await status(id)).toMatchObject({ status: 'completed', projectId: original.projectId, projectRoot: original.projectRoot });
    expect(await readdir(legacyOutput)).toEqual([]);
    expect(await readdir(output)).toEqual(['第一次.pandastage']);
  });
});

it.each([24, 33, -12])('rejects a truncated required PNG (end %i) and identifies the editable draft gap', async end => {
  await withCompileRecoveryFixture(async ({ output, action, submit, settle, restart, status }) => {
    const background = action.media.bg!;
    const originalImage = await readFile(background);
    await writeFile(background, originalImage.subarray(0, end));
    const strict = randomUUID();
    await submit(strict, action);
    expect(await settle(strict)).toMatchObject({ status: 'failed', gaps: {
      shotKeys: ['first'], missingRecordings: [], failedMedia: [{ key: 'bg', sourceName: '背景.png', code: 'ASSET_IMPORT_INVALID_CONTENT' }],
    } });
    expect(await readdir(output)).toEqual([]);
    const draftId = randomUUID();
    await submit(draftId, { ...action, name: '背景缺项', sheet: { ...action.sheet, productionMode: 'draft' } });
    const draft = await settle(draftId);
    expect(draft).toMatchObject({ status: 'completed', delivery: 'editable-project-with-gaps', gaps: {
      shotKeys: ['first'], failedMedia: [{ key: 'bg', sourceName: '背景.png' }],
    } });
    const saved = (await new ProjectService().openReadOnly(draft.projectRoot)).project;
    expect(saved.shots[0]!.backgroundLayerId).toBeFalsy();
    expect(saved.shots[0]!.dialogues[0]!.audioClipId).toBeTruthy();
    await restart();
    expect(await status(draftId)).toMatchObject({ status: 'completed', gaps: draft.gaps });
    await writeFile(background, originalImage);
    const rebuilt = randomUUID();
    await submit(rebuilt, { ...action, name: '已换回有效背景' });
    expect(await settle(rebuilt)).toMatchObject({ status: 'completed', delivery: 'editable-project' });
  });
});

it.each([0, 33])('isolates a %i-byte authorized spare without changing the valid background or recording binding', async size => {
  await withCompileRecoveryFixture(async ({ source, wave, action, submit, settle, restart, status }) => {
    const empty = path.join(source, '空备用.png');
    await writeFile(empty, (await readFile(action.media.bg!)).subarray(0, size));
    const id = randomUUID();
    await submit(id, { ...action, media: { empty, ...action.media },
      sheet: { ...action.sheet, productionMode: 'draft' } });
    const draft = await settle(id);
    expect(draft).toMatchObject({ status: 'completed', delivery: 'editable-project-with-gaps',
      gaps: { missingRecordings: [], failedMedia: [{ key: 'empty', sourceName: '空备用.png', code: 'ASSET_IMPORT_INVALID_CONTENT' }] } });
    const saved = (await new ProjectService().openReadOnly(draft.projectRoot)).project;
    const shot = saved.shots[0]!;
    expect(shot.backgroundLayerId).toBeTruthy();
    const voice = saved.assets.find(asset => asset.id === shot.audioClips.find(clip => clip.id === shot.dialogues[0]!.audioClipId)?.assetId)!;
    expect(await readFile(path.join(draft.projectRoot, voice.relativePath))).toEqual(wave);
    const receipt = JSON.parse(await readFile(draft.receiptPath, 'utf8'));
    expect(receipt.media).toEqual(expect.arrayContaining([{ key: 'empty', sourceName: '空备用.png', importStatus: 'rejected', code: 'ASSET_IMPORT_INVALID_CONTENT' },
      expect.objectContaining({ key: 'bg', kind: 'image' }), expect.objectContaining({ key: 'voice', kind: 'audio' })]));
    await restart();
    expect(await status(id)).toMatchObject({ status: 'completed', gaps: draft.gaps });
  });
});

it('does not classify a real staging read failure as an optional malformed image', async () => {
  await withCompileRecoveryFixture(async ({ source, output, action, submit, settle }) => {
    const spare = path.join(source, '备用读取失败.png');
    await writeFile(spare, await readFile(action.media.bg!));
    const originalImport = AssetImportService.prototype.importCandidates;
    const { open: originalOpen } = await vi.importActual<typeof fsPromises>('node:fs/promises');
    let failed = false;
    const wrapped = vi.spyOn(AssetImportService.prototype, 'importCandidates').mockImplementationOnce(async function (this: AssetImportService, ...args) {
      const read = vi.spyOn(fsPromises, 'open').mockImplementation(async (file, flags, mode) => {
        if (path.basename(String(file)) === path.basename(spare) && flags === 'r') {
          failed = true;
          throw Object.assign(Error('staging file read failed'), { code: 'EIO' });
        }
        return originalOpen(file, flags, mode);
      });
      try { return await originalImport.apply(this, args); }
      finally { read.mockRestore(); }
    });
    try {
      const id = randomUUID();
      await submit(id, { ...action, media: { spare, ...action.media },
        sheet: { ...action.sheet, productionMode: 'draft' } });
      const result = await settle(id);
      expect(failed).toBe(true);
      expect(result).toMatchObject({ status: 'failed' });
      expect(await readdir(output)).toEqual([]);
    } finally { wrapped.mockRestore(); }
  });
});

it('reports the missing owned assets directory and affected original lines without requiring source access', async () => {
  await withCompileRecoveryFixture(async ({ root, action, submit, settle, restart, status, shelf }) => {
    const id = randomUUID();
    await submit(id, action);
    const delivery = await settle(id);
    const saved = (await new ProjectService().openReadOnly(delivery.projectRoot)).project;
    const shot = saved.shots[0]!, line = shot.dialogues[0]!;
    const assets = path.join(delivery.projectRoot, 'assets'), offline = path.join(root, 'assets-offline');
    const projectBytes = await readFile(path.join(delivery.projectRoot, 'project.json'));
    await rename(assets, offline);
    await restart();
    expect(await status(id)).toMatchObject({ status: 'completed', delivery: 'editable-project-with-gaps',
      gaps: { assetsDirectoryMissing: true, shotKeys: ['first'], missingRecordings: [1],
        recordingIssues: [{ ordinal: 1, shotId: shot.id, dialogueId: line.id, reason: 'missing' }] } });
    const background = saved.assets.find(asset => asset.kind === 'image')!;
    const movedBackground = path.join(root, 'offline.png');
    await rename(path.join(offline, path.basename(background.relativePath)), movedBackground);
    await rename(offline, assets);
    const partial = await status(id);
    expect(partial).toMatchObject({ status: 'completed', delivery: 'editable-project-with-gaps',
      gaps: { shotKeys: ['first'], missingRecordings: [], failedMedia: [
        { key: 'bg', sourceName: '背景.png', code: 'ASSET_CANVAS_IMAGE_SOURCE_MISSING' },
      ] } });
    expect(partial.gaps).not.toHaveProperty('assetsDirectoryMissing');
    const restoredFile = path.join(delivery.projectRoot, background.relativePath);
    await writeFile(restoredFile, (await readFile(movedBackground)).subarray(0, 33));
    expect(await status(id)).toMatchObject({ delivery: 'editable-project-with-gaps', gaps: { shotKeys: ['first'] } });
    await rm(restoredFile);
    await rename(movedBackground, restoredFile);
    expect(await status(id)).toMatchObject({ status: 'completed', delivery: 'editable-project' });
    expect(await readFile(path.join(delivery.projectRoot, 'project.json'))).toEqual(projectBytes);
    await shelf.setAgentAccess(assets, { level: 3 });
    await rename(assets, offline);
    expect(await status(id)).toMatchObject({ status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4' });
    await rename(offline, assets);
    await shelf.setAgentAccess(assets, { level: 5 });
    await rename(assets, offline);
    await symlink(offline, assets, 'junction');
    expect(await status(id)).toMatchObject({ status: 'failed' });
    await rm(assets, { force: true }); await rename(offline, assets);
    expect(await status(id)).toMatchObject({ status: 'completed', delivery: 'editable-project' });
  });
});

it('uses the original durable project identity for project-scoped recovery and does not widen that grant', async () => {
  await withCompileRecoveryFixture(async ({ output, action, submit, settle, restart, status, shelf }) => {
    const id = randomUUID();
    await submit(id, action);
    const delivery = await settle(id);
    expect(delivery.status).toBe('completed');
    const bytes = await readFile(path.join(delivery.projectRoot, 'project.json'));
    await restart();
    await shelf.setAgentAccess(delivery.projectRoot, { level: 4, projectId: delivery.projectId });
    expect(shelf.canOperate(delivery.projectRoot, 4, delivery.projectId)).toBe(true);
    expect(await status(id)).toMatchObject({ status: 'completed', projectId: delivery.projectId });
    expect(await submit(id, action)).toMatchObject({ status: 'completed', projectId: delivery.projectId });
    expect(await submit(randomUUID(), action)).toMatchObject({ status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4' });
    expect(await readdir(output)).toEqual(['第一次.pandastage']);
    await shelf.setAgentAccess(delivery.projectRoot, { level: 4, projectId: randomUUID() });
    expect(await status(id)).toMatchObject({ status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4' });
    expect(JSON.stringify(await status(id))).not.toContain(delivery.projectRoot);
    await shelf.setAgentAccess(delivery.projectRoot, { level: 3 });
    expect(await status(id)).toMatchObject({ status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4' });
    await shelf.setAgentAccess(delivery.projectRoot, { level: 5 });
    expect(await status(id)).toMatchObject({ status: 'completed', projectId: delivery.projectId });
    expect(await readFile(path.join(delivery.projectRoot, 'project.json'))).toEqual(bytes);
  });
});

it('allows the original legacy job to retry after permission was revoked during admission', async () => {
  await withCompileRecoveryFixture(async ({ output, source, shelf, restart, call }) => {
    const operationId = randomUUID(), action = unavailableLegacySubmission(source, output);
    const submit = () => call('episode.produce', { operationId, action });
    const { link } = await vi.importActual<typeof fsPromises>('node:fs/promises');
    const probe = vi.spyOn(fsPromises, 'link').mockImplementation(async (...args) => {
      await link(...args);
      if (String(args[1]).endsWith(path.join('episode-compile', operationId + '.json')))
        await shelf.setAgentAccess(output, { level: 4 });
    });
    try {
      expect(await submit()).toMatchObject({ status: 'failed', phase: '权限暂停', message: 'AGENT_ACCESS_REQUIRED_L5' });
      expect(await readdir(output)).toEqual([]);
    } finally { probe.mockRestore(); }
    await shelf.setAgentAccess(output, { level: 5 });
    await restart();
    expect(await call('episode.produce', { operationId, action: { ...action, sheet: { ...action.sheet, name: '另一单' } } }))
      .toMatchObject({ status: 'conflict' });
    expect(await submit()).toMatchObject({ status: 'running' });
    // The deliberately absent source stops the retry before speech, as for a fresh submission.
    await vi.waitFor(async () => expect(await call('episode.produce', { operationId, action: { kind: 'status' } }))
      .toMatchObject({ status: 'failed' }));
  });
});

it('retains the legacy-first operation identity across failed production and a fresh automation service', async () => {
  await withCompileRecoveryFixture(async ({ root, source, output, action, submit, restart, call }) => {
    const legacyOutput = path.join(root, 'legacy-output');
    await mkdir(legacyOutput);
    const id = randomUUID(), original = unavailableLegacySubmission(source, legacyOutput);
    const legacy = (submission: object) => call('episode.produce', { operationId: id, action: submission });
    const legacyStatus = () => legacy({ kind: 'status' });
    expect(await legacy(original)).toMatchObject({ status: 'running' });
    await vi.waitFor(async () => expect(await legacyStatus()).toMatchObject({ status: 'failed' }));
    expect(await submit(id, action)).toMatchObject({ status: 'conflict' });
    await restart();
    expect(await submit(id, action)).toMatchObject({ status: 'conflict' });
    expect(await legacy({ ...original, sheet: { ...original.sheet, name: '另单' } })).toMatchObject({ status: 'conflict' });
    expect(await legacy(original)).toMatchObject({ status: 'running' });
    await vi.waitFor(async () => expect(await legacyStatus()).toMatchObject({ status: 'failed' }));
    expect(await readdir(output)).toEqual([]);
    expect(await readdir(legacyOutput)).toEqual([]);
  });
});

it('cancels a running compile before an unrelated completed receipt read finishes', async () => {
  await withCompileRecoveryFixture(async ({ output, source, action, submit, settle, status, call, shelf, restart }) => {
    const old = randomUUID(), fresh = randomUUID();
    await submit(old, action);
    const original = await settle(old);
    expect(original).toMatchObject({ status: 'completed' });
    const oldBytes = await readFile(original.receiptPath);
    await restart();
    let enteredImport = false, enteredRead = false;
    let releaseImport!: () => void, releaseRead!: () => void;
    const importGate = new Promise<void>(resolve => { releaseImport = resolve; });
    const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
    const actualImport = AssetImportService.prototype.importCandidates;
    const importProbe = vi.spyOn(AssetImportService.prototype, 'importCandidates').mockImplementationOnce(async function (this: AssetImportService, ...args) {
      enteredImport = true; await importGate; return actualImport.apply(this, args);
    });
    const { open: actualOpen } = await vi.importActual<typeof fsPromises>('node:fs/promises');
    const readProbe = vi.spyOn(fsPromises, 'open').mockImplementation(async (file, flags, mode) => {
      if (path.basename(String(file)) === 'episode-receipt.json' && String(file) === original.receiptPath && flags === 'r') {
        enteredRead = true; await readGate;
      }
      return actualOpen(file, flags, mode);
    });
    let previousQuery: Promise<CompileFixtureResult> | undefined;
    let cancellation: Promise<CompileFixtureResult> | undefined;
    try {
      expect(await submit(fresh, { ...action, name: '被取消新单' })).toMatchObject({ status: 'running' });
      await vi.waitFor(() => expect(enteredImport).toBe(true));
      expect(await call('episode.produce', { operationId: old, action: unavailableLegacySubmission(source, output) }))
        .toMatchObject({ status: 'conflict' });
      previousQuery = status(old);
      await vi.waitFor(() => expect(enteredRead).toBe(true));
      // Even while the unrelated history read is blocked, scoped cancellation
      // must still reject insufficient grants and immediately accept L5.
      const cancel = () => call('episode.compile', { mode: 'create', operationId: fresh, action: { kind: 'cancel' } });
      await shelf.setAgentAccess(output, { level: 4 });
      let response: CompileFixtureResult | undefined;
      cancellation = cancel().then(result => { response = result; return result; });
      await vi.waitFor(() => expect(response).toMatchObject({ status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L5' }), { timeout: 1000 });
      await shelf.setAgentAccess(output, { level: 5 });
      response = undefined;
      cancellation = cancel().then(result => { response = result; return result; });
      await vi.waitFor(() => expect(response).toMatchObject({ cancelAccepted: true }), { timeout: 1000 });
      releaseImport();
      expect(await settle(fresh)).toMatchObject({ status: 'cancelled' });
      releaseRead();
      expect(await previousQuery).toMatchObject({ status: 'completed', projectId: original.projectId });
      expect(await readFile(original.receiptPath)).toEqual(oldBytes);
      expect(await readdir(output)).toEqual(['第一次.pandastage']);
    } finally {
      releaseImport(); releaseRead();
      await previousQuery?.catch(() => undefined);
      await cancellation?.catch(() => undefined);
      await settle(fresh).catch(() => undefined);
      importProbe.mockRestore(); readProbe.mockRestore();
    }
    // A duplicate submit must not undo the user's cancellation, before or after restarting.
    expect(await submit(fresh, { ...action, name: '被取消新单' })).toMatchObject({ status: 'cancelled' });
    await restart();
    expect(await status(fresh)).toMatchObject({ status: 'cancelled', operationId: fresh });
    expect(await submit(fresh, { ...action, name: '被取消新单' })).toMatchObject({ status: 'cancelled' });
    expect(await submit(fresh, action)).toMatchObject({ status: 'conflict' });
    expect(await call('episode.compile', { mode: 'create', operationId: fresh, action: { kind: 'cancel' } }))
      .toMatchObject({ status: 'cancelled', cancelAccepted: false });
    await shelf.setAgentAccess(output, { level: 3 });
    expect(await status(fresh)).toMatchObject({ status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4' });
    expect(await readdir(output)).toEqual(['第一次.pandastage']);
  });
});

it('does not use project-only authorization to discover an old unbound receipt identity', async () => {
  await withCompileRecoveryFixture(async ({ root, action, submit, settle, restart, status, shelf }) => {
    const id = randomUUID();
    await submit(id, action);
    const original = await settle(id);
    const checkpoint = path.join(root, 'production-recovery', 'episode-compile', id + '.json');
    const record = JSON.parse(await readFile(checkpoint, 'utf8'));
    expect(record.projectId).toBe(original.projectId);
    delete record.projectId;
    await writeFile(checkpoint, JSON.stringify(record));
    await restart();
    // Before the trusted store is upgraded, a caller's grant for a claimed
    // identity cannot serve as evidence of which project the operation owns.
    await shelf.setAgentAccess(original.projectRoot, { level: 4, projectId: original.projectId });
    expect(await status(id)).toMatchObject({ status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4' });
    expect(JSON.parse(await readFile(checkpoint, 'utf8'))).not.toHaveProperty('projectId');
    await shelf.setAgentAccess(original.projectRoot, { level: 5 });
    expect(await status(id)).toMatchObject({ status: 'completed', projectId: original.projectId });
    expect(JSON.parse(await readFile(checkpoint, 'utf8'))).toMatchObject({ projectId: original.projectId });
    await shelf.setAgentAccess(original.projectRoot, { level: 4, projectId: original.projectId });
    expect(await status(id)).toMatchObject({ status: 'completed', projectId: original.projectId });
    const receipt = JSON.parse(await readFile(original.receiptPath, 'utf8'));
    await writeFile(original.receiptPath, JSON.stringify({ ...receipt, projectId: randomUUID() }));
    expect(await status(id)).toMatchObject({ status: 'failed' });
    await writeFile(original.receiptPath, JSON.stringify(receipt));
    expect(await status(id)).toMatchObject({ status: 'completed', projectId: original.projectId });
  });
});

it('does not accept a cancellation after the native publication phase begins', async () => {
  await withCompileRecoveryFixture(async ({ output, action, submit, settle, call }) => {
    const original = ProjectService.prototype.publishEpisode;
    let entered = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const probe = vi.spyOn(ProjectService.prototype, 'publishEpisode').mockImplementationOnce(async function (this: ProjectService, ...args) {
      entered = true; await gate; return original.apply(this, args);
    });
    const id = randomUUID();
    try {
      expect(await submit(id, action)).toMatchObject({ status: 'running' });
      await vi.waitFor(() => expect(entered).toBe(true));
      expect(await call('episode.compile', { mode: 'create', operationId: id, action: { kind: 'cancel' } }))
        .toMatchObject({ status: 'running', phase: '交付', cancelAccepted: false });
      release();
      expect(await settle(id)).toMatchObject({ status: 'completed', delivery: 'editable-project' });
      expect(await readdir(output)).toEqual(['第一次.pandastage']);
    } finally { release(); await settle(id).catch(() => undefined); probe.mockRestore(); }
  });
});

it('keeps two independent image identities over one delivered file when either name is selected', async () => {
  await withCompileRecoveryFixture(async ({ action, submit, settle, source, restart, status }) => {
    const stage = path.join(source, '舞台.png');
    await writeFile(stage, await readFile(action.media.bg!));
    const id = randomUUID(), first = action.sheet.shots[0]!;
    const second = { ...first, key: 'second', script: '镜头：落幕\n时长：1800ms\n背景：背景' };
    await submit(id, { ...action, media: { ...action.media, stage }, sheet: { ...action.sheet,
      shots: [{ ...first, script: first.script.replace('背景：背景', '背景：舞台') }, second] } });
    const result = await settle(id);
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed', delivery: 'editable-project' });
    const owner = new ProjectService();
    const { project } = await owner.openReadOnly(result.projectRoot);
    const [bg, alternate] = ['背景', '舞台'].map(name => project.assets.find(asset => asset.name === name)!);
    expect(alternate!.id).not.toBe(bg!.id);
    expect(alternate).toMatchObject({ relativePath: bg!.relativePath, sha256: bg!.sha256 });
    expect(project.shots.map(shot => shot.layers.find(layer => layer.id === shot.backgroundLayerId)?.source))
      .toMatchObject([{ assetId: alternate!.id }, { assetId: bg!.id }]);
    const receipt = JSON.parse(await readFile(result.receiptPath, 'utf8'));
    expect(receipt.media).toMatchObject([{ key: 'bg', sourceName: '背景.png', assetId: bg!.id },
      { key: 'voice' }, { key: 'stage', sourceName: '舞台.png', assetId: alternate!.id }]);
    const allowed = recordPartSourceEvidence(project, bg!.id, bg!.sha256!,
      { use: 'project-use', decision: 'allowed', basis: '背景可用' });
    await owner.save(result.projectRoot, recordPartSourceEvidence(allowed, alternate!.id, alternate!.sha256!,
      { use: 'project-use', decision: 'restricted', basis: '舞台待确认' }));
    await restart();
    expect((await status(id)).status).toBe('completed');
    const reopened = (await owner.openReadOnly(result.projectRoot)).project;
    expect(readImageSourceEvidence(reopened, bg!.id, 'project-use').status).toBe('allowed');
    expect(readImageSourceEvidence(reopened, alternate!.id, 'project-use').status).toBe('restricted');
  });
});

it('moves only owned episode inputs into assembly and delivery while retaining separate names and bindings', async () => {
  await withCompileRecoveryFixture(async ({ action, submit, settle, source, wave }) => {
    const other = path.join(source, '另一个名字.wav');
    await writeFile(other, wave);
    const links: string[][] = [];
    const { link } = await vi.importActual<typeof fsPromises>('node:fs/promises');
    const probe = vi.spyOn(fsPromises, 'link').mockImplementation(async (from, to) => {
      links.push([String(from), String(to)]);
      await link(from, to);
    });
    try {
      const id = randomUUID();
      const sha256 = createHash('sha256').update(wave).digest('hex');
      await submit(id, { ...action, media: { ...action.media, alternate: other },
        sheet: { ...action.sheet, shots: [{ ...action.sheet.shots[0]!, requirements: [
          { kind: 'sound', key: 'effect', detail: '同版独立音效', required: true,
            edit: { mediaKey: 'alternate', sha256, startMs: 0, endMs: 400, volume: 1 } },
        ] }] } });
      const result = await settle(id);
      expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
      const receipt = JSON.parse(await readFile(result.receiptPath, 'utf8'));
      const [, original, alternate] = receipt.media;
      expect(alternate).toMatchObject({ sourceName: '另一个名字.wav', key: 'alternate', sha256: original.sha256 });
      expect(alternate.assetId).not.toBe(original.assetId);
      expect(original).toMatchObject({ sourceName: '旁白.wav', recordingOrdinals: [1] });
      expect(links.filter(([from]) => from!.startsWith(source))).toHaveLength(0);
      expect(links.filter(([from]) => path.basename(path.dirname(from!)).startsWith('.input-'))).toHaveLength(2);
      expect(links.filter(([, to]) => to!.startsWith(path.join(result.projectRoot, 'assets')))).toHaveLength(2);
      expect(await readFile(other)).toEqual(wave);
      const { project } = await new ProjectService().openReadOnly(result.projectRoot);
      expect(project.shots[0]!.audioClips).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: 'sfx', assetId: alternate.assetId }),
        expect.objectContaining({ role: 'dialogue', assetId: original.assetId }),
      ]));
      const voice = project.assets.find(row => row.id === original.assetId)!;
      expect(project.assets.find(row => row.id === alternate.assetId)).toMatchObject({
        name: '另一个名字', relativePath: voice.relativePath, sha256: voice.sha256,
      });
      expect((await fsPromises.stat(path.join(result.projectRoot, voice.relativePath))).nlink).toBe(1);
    } finally { probe.mockRestore(); }
  });
});

it('fills only authorized missing readings, coalesces repeated speech and shares actual recording analysis', async () => {
  await withCompileRecoveryFixture(async ({ action, submit, settle, wave }) => {
    const parse = vi.spyOn(scenes, 'parseStructuredSceneBlocks');
    const voiced = Buffer.from(wave);
    for (let i = 44 + 1600; i < 44 + 4800; i += 2) voiced.writeInt16LE((i % 4 ? 1 : -1) * 10000, i);
    const analyze = vi.spyOn(FFmpegAdapter.prototype, 'prepareDialogueAudio');
    const render = vi.spyOn(localSpeech, 'renderLocalSpeech').mockImplementation(async (_, lines, accept) => {
      expect(lines).toEqual([{ text: '读法', rate: 0, pitch: 0 }]);
      await accept(0, voiced);
      expect(analyze).toHaveBeenCalledOnce();
    });
    const voiceBatch = { provider: 'windows-sapi' as const, voice: '本机', lines: [1, 2, 3].map(ordinal => ({
      ordinal, text: '开始了。', speaker: '旁白', spokenText: ordinal === 1 ? '不使用' : '读法', voice: { rate: 0, pitch: 0 },
    })) };
    const request = { ...action, voiceBatch, sheet: { ...action.sheet, shots: ['a', 'b', 'c'].map(key => ({
      ...action.sheet.shots[0]!, key, script: action.sheet.shots[0]!.script.replace('开场', '开场' + key),
    })) } };
    try {
      const id = randomUUID();
      await submit(id, request);
      const result = await settle(id);
      expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
      expect(render).toHaveBeenCalledOnce();
      const whole = request.sheet.shots.map(shot => shot.script).join('\n---\n');
      expect(parse.mock.calls.filter(([input]) => input === whole)).toHaveLength(1);
      const receipt = JSON.parse(await readFile(result.receiptPath, 'utf8'));
      expect(receipt.voiceBatch).toMatchObject({ lines: 2, distinct: 1, cacheMisses: 1, completedOrdinals: [2, 3], externalCalls: 0 });
      expect(receipt.audioPreparation).toMatchObject({ analyzedRecordings: 2, lines: [
        { ordinal: 1, silent: 13 }, { ordinal: 2, windows: 13 }, { ordinal: 3, windows: 13 },
      ] });
      expect(receipt.audioPreparation.lines[1].emphasized).toBeGreaterThan(0);
      expect(receipt.audioPreparation.lines[1].silent).toBeGreaterThan(0);
      expect(receipt.dialogues[0].audioAssetId).not.toBe(receipt.dialogues[1].audioAssetId);
      expect(receipt.dialogues[2].audioAssetId).toBe(receipt.dialogues[1].audioAssetId);
      const stale = randomUUID();
      await submit(stale, { ...request, name: '旧文', voiceBatch: { ...voiceBatch, lines: [{ ...voiceBatch.lines[1]!, text: '旧文' }] } });
      expect(await settle(stale)).toMatchObject({ status: 'failed' });
      expect(render).toHaveBeenCalledOnce();
    } finally { parse.mockRestore(); render.mockRestore(); analyze.mockRestore(); }
  });
});

it('isolates single-line WAV analysis failure without affecting valid lines or re-synthesizing (#2746)', async () => {
  await withCompileRecoveryFixture(async ({ action, submit, settle, wave }) => {
    const voicedA = Buffer.from(wave);
    const voicedB = Buffer.from(wave);
    for (let i = 44 + 1600; i < 44 + 4800; i += 2) {
      voicedA.writeInt16LE((i % 4 ? 1 : -1) * 9000, i);
      voicedB.writeInt16LE((i % 4 ? 1 : -1) * 11000, i);
    }
    const failDigest = createHash('sha256').update(voicedA).digest('hex');
    const origPrepare = FFmpegAdapter.prototype.prepareDialogueAudio;
    const analyzeSpy = vi.spyOn(FFmpegAdapter.prototype, 'prepareDialogueAudio').mockImplementation(function (
      this: FFmpegAdapter,
      source,
      sha256,
      assertCurrent,
      signal,
      options,
    ) {
      if (sha256 === failDigest) return Promise.reject(new Error('corrupt line analysis'));
      return origPrepare.call(this, source, sha256, assertCurrent, signal, options);
    });
    const render = vi.spyOn(localSpeech, 'renderLocalSpeech').mockImplementation(async (_, _lines, accept) => {
      await accept(0, voicedA);
      await accept(1, voicedB);
    });
    const voiceBatch = {
      provider: 'windows-sapi' as const,
      voice: '本机',
      lines: [
        { ordinal: 2, text: '开始了。', speaker: '旁白', spokenText: '坏分析句', voice: { rate: 0, pitch: 0 } },
        { ordinal: 3, text: '开始了。', speaker: '旁白', spokenText: '正常句', voice: { rate: 0, pitch: 0 } },
      ],
    };
    const request = {
      ...action,
      voiceBatch,
      sheet: {
        ...action.sheet,
        shots: ['a', 'b', 'c'].map(key => ({
          ...action.sheet.shots[0]!,
          key,
          script: action.sheet.shots[0]!.script.replace('开场', '开场' + key),
        })),
      },
    };
    try {
      const id = randomUUID();
      await submit(id, request);
      const result = await settle(id);
      expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
      expect(result.gaps).toMatchObject({ pendingMouthAnalysis: [2] });
      // Synthesis ran only once — never retried because of line 2's analysis failure!
      expect(render).toHaveBeenCalledOnce();
      const receipt = JSON.parse(await readFile(result.receiptPath, 'utf8'));
      expect(receipt.audioPreparation.analyzedRecordings).toBe(2); // ordinal 1 + ordinal 3 succeeded
      expect(receipt.audioPreparation.lines.map((row: { ordinal: number }) => row.ordinal)).toEqual([1, 3]);
    } finally {
      render.mockRestore();
      analyzeSpy.mockRestore();
    }
  });
});

it.each(['unlink-failed', 'revoked-after-unlink'])('preserves unverified shared bytes on %s', async failure => {
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'panda-episode-ownership-')));
  const from = path.join(root, 'assembly'), to = path.join(root, 'final');
  const { unlink } = await vi.importActual<typeof fsPromises>('node:fs/promises');
  const source = path.join(from, 'line.wav'), target = path.join(to, 'line.wav');
  await mkdir(from); await mkdir(to); await writeFile(source, 'original');
  const stage = new OwnedTreeLedger(from), delivery = new OwnedTreeLedger(to);
  stage.trackDirectory(from, pinOwnedDirectory(from)); delivery.trackDirectory(to, pinOwnedDirectory(to));
  stage.trackFile(source, await fsPromises.stat(source, { bigint: true }));
  let revoked = false;
  const remove = vi.spyOn(fsPromises, 'unlink').mockImplementationOnce(async file => {
    if (failure === 'revoked-after-unlink') await unlink(file);
    await writeFile(target, 'modified');
    if (failure === 'unlink-failed') throw Error('denied');
    revoked = true;
  });
  try {
    await expect(stage.transferFile(source, target, delivery, () => { if (revoked) throw Error('denied'); })).rejects.toThrow('denied');
    expect(delivery.cleanupPending).toBe(true);
    expect(await delivery.cleanupWithin()).toBe(false);
    await stage.cleanupWithin();
    expect(await readFile(target, 'utf8')).toBe('modified');
    if (!revoked) expect(await readFile(source, 'utf8')).toBe('modified');
  } finally { remove.mockRestore(); await rm(root, { recursive: true, force: true }); }
});

it.each(['sound', 'music'] as const)('rechecks the independent %s and its exact shot on restart and restoration', async kind => {
  await withCompileRecoveryFixture(async ({ source, wave, action, submit, settle, status, restart }) => {
    const sound = Buffer.from(wave);
    sound.writeInt16LE(1234, 44);
    const file = path.join(source, '独立.wav');
    await writeFile(file, sound);
    const sha256 = createHash('sha256').update(sound).digest('hex');
    const id = randomUUID();
    const row = action.sheet.shots[0]!;
    await submit(id, { ...action, media: { ...action.media, fx: file }, recordings: { 1: 'voice', 2: 'voice' },
      sheet: { ...action.sheet, shots: [{ ...row, fidelity: 'director', requirements: [
        { key: 'fx', kind, detail: '独立音轨', required: true, edit: { sha256, startMs: 0, endMs: 400, volume: 1 } },
      ] }, { ...row, key: 'second', script: row.script.replace('开场', '转场') }] } });
    const original = await settle(id);
    expect(original, JSON.stringify(original)).toMatchObject({ delivery: 'editable-project' });
    const { project } = await new ProjectService().openReadOnly(original.projectRoot);
    const asset = project.assets.find(item => item.sha256 === sha256)!;
    const owned = path.join(original.projectRoot, asset.relativePath);
    await rename(owned, owned + '.bak');
    await restart();
    const gaps = (code: string) => ({ delivery: 'editable-project-with-gaps', gaps: {
      missingRecordings: [], shotKeys: ['first'], failedMedia: [{ key: 'fx', sourceName: '独立.wav', code }],
    } });
    expect(await status(id)).toMatchObject(gaps('ASSET_AUDIO_SOURCE_MISSING'));
    await writeFile(owned, wave);
    expect(await status(id)).toMatchObject(gaps('ASSET_AUDIO_READ_FAILED'));
    await writeFile(owned, sound);
    expect(await status(id)).toMatchObject({ delivery: 'editable-project' });
  });
});

async function createAcousticCastSource(source: string, background: string) {
  const root = path.join(source, '角色.pandastage');
  const { project: library } = await new ProjectService().create(root, { name: '角色' });
  const png = await readFile(background), assetId = randomUUID();
  await writeFile(path.join(root, 'assets', 'actor.png'), png);
  const actor = new CharacterService().create({ ...library, assets: [{ id: assetId, name: '原画',
    relativePath: 'assets/actor.png', kind: 'image', mimeType: 'image/png',
    width: png.readUInt32BE(16), height: png.readUInt32BE(20), usage: 'character', keywords: [],
    sha256: createHash('sha256').update(png).digest('hex') }] },
  { name: '甲', expressions: [{ name: '默认', assetId }] });
  const data = JSON.stringify(actor), characterId = actor.characters[0]!.id;
  await writeFile(path.join(root, 'project.json'), data);
  const castSource = { projectRoot: root, projectId: library.id, sha256: createHash('sha256').update(data).digest('hex') };
  return { castSource, characterId };
}

it('shares one acoustic pass for two editable performances without staging another PCM file', async () => {
  await withCompileRecoveryFixture(async ({ action, submit, settle, source, wave }) => {
    const { castSource, characterId } = await createAcousticCastSource(source, action.media.bg!);
    const voice = Buffer.from(wave);
    for (let i = 44; i < voice.length; i += 2) voice.writeInt16LE(Math.round(6000 * Math.sin(i / 9)), i);
    await writeFile(action.media.voice!, voice);
    const direct = vi.spyOn(FFmpegAdapter.prototype, 'decodeMouthPosePcmFromWavBytes');
    const fallback = vi.spyOn(FFmpegAdapter.prototype, 'decodeMouthPosePcm');
    try {
      const id = randomUUID();
      await submit(id, { ...action, recordings: { 1: 'voice', 2: 'voice' }, castSource,
        sheet: { ...action.sheet, shots: ['first', 'second'].map(key => ({ ...action.sheet.shots[0]!, key,
          performance: { mouthMode: 'acoustic' as const }, scene: { cast: { '0': { characterId } } },
          script: '镜头：' + key + '\n时长：1800ms\n出场：师父\n对白：\n师父：开始了。' })) } });
      const result = await settle(id);
      expect(result, JSON.stringify(result)).toMatchObject({ delivery: 'editable-project' });
      const { project } = await new ProjectService().openReadOnly(result.projectRoot);
      const lines = project.shots.map(shot => shot.dialogues[0]!);
      expect(lines).toHaveLength(2);
      expect(lines[0]!.id).not.toBe(lines[1]!.id);
      expect(lines[0]!.speechSteps).toMatchObject({ kind: 'recording', mode: 'acoustic',
        sha256: createHash('sha256').update(voice).digest('hex') });
      expect(lines[0]!.speechSteps).toEqual(lines[1]!.speechSteps);
      expect(direct).toHaveBeenCalledOnce();
      expect(fallback).not.toHaveBeenCalled();
    } finally { direct.mockRestore(); fallback.mockRestore(); }
  });
});

it('assembles the fast independent shot while a later reading is outstanding and retains its exact dialogue', async () => {
  await withCompileRecoveryFixture(async ({ action, submit, settle, wave, source }) => {
    const { castSource, characterId } = await createAcousticCastSource(source, action.media.bg!);
    const { AutoSubtitleAudioService } = await import('../../src/domain/services/AutoSubtitleAudioService');
    const apply = vi.spyOn(AutoSubtitleAudioService.prototype, 'apply');
    let earlyId: string | undefined;
    const render = vi.spyOn(localSpeech, 'renderLocalSpeech').mockImplementation(async (_, lines, accept) => {
      expect(lines).toHaveLength(3);
      // The first request is slow; the last fails without a WAV.
      await accept(1, wave);
      expect(apply).toHaveBeenCalledOnce();
      earlyId = apply.mock.results[0]!.value.dialogueIds[0];
      const slow = Buffer.from(wave);
      slow.writeInt16LE(1000, 44);
      await accept(0, slow);
    });
    const voiceBatch = { provider: 'windows-sapi' as const, voice: '本机', lines: [1, 2, 3].map(ordinal => ({
      ordinal, text: '开始了。', speaker: ordinal === 2 ? '师父' : '旁白', spokenText: '读法' + ordinal, voice: { rate: 0, pitch: 0 },
    })) };
    try {
      const id = randomUUID();
      await submit(id, { ...action, recordings: {}, voiceBatch, castSource, sheet: { ...action.sheet, productionMode: 'draft',
        shots: ['slow', 'fast', 'missing'].map(key => ({ ...action.sheet.shots[0]!, key,
          ...(key === 'fast' ? { script: '镜头：fast\n时长：1800ms\n出场：师父\n对白：\n师父：开始了。',
            scene: { cast: { '0': { characterId } } } } : { script: action.sheet.shots[0]!.script.replace('开场', key) }) })) } });
      const result = await settle(id);
      expect(result, JSON.stringify(result)).toMatchObject({ delivery: 'editable-project-with-gaps', gaps: { missingRecordings: [3] } });
      expect(earlyId).toBeTruthy();
      expect(apply).toHaveBeenCalledTimes(2);
      const receipt = JSON.parse(await readFile(result.receiptPath, 'utf8'));
      expect(receipt.voiceBatch).toMatchObject({ completedOrdinals: [1, 2], earlyShotKeys: ['fast', 'slow'], externalWaitMs: 0 });
      const { project } = await new ProjectService().openReadOnly(result.projectRoot);
      const shot = project.shots[1]!;
      expect(shot.dialogues[0]).toMatchObject({ id: earlyId, characterId: project.characters[0]!.id,
        speakerLayerId: shot.layers.find(layer => layer.source.kind === 'character')!.id });
      const clip = shot.audioClips[0]!;
      const asset = project.assets.find(item => item.id === clip.assetId)!;
      expect(asset.sha256).toBe(createHash('sha256').update(wave).digest('hex'));
      expect(clip.name).toBe(asset.name);
    } finally { render.mockRestore(); apply.mockRestore(); }
  });
});

it('reuses only matching voices after strict rejection and a later script revision', async () => {
  await withCompileRecoveryFixture(async ({ action, submit, settle, wave, restart }) => {
    const requests: string[][] = [];
    const render = vi.spyOn(localSpeech, 'renderLocalSpeech').mockImplementation(async (_, lines, accept) => {
      requests.push(lines.map(row => row.text));
      for (const [index, line] of lines.entries()) {
        if (requests.length === 1 && line.text === '待补') continue;
        const audio = Buffer.from(wave);
        audio.writeUInt16LE(line.text.charCodeAt(0), 44);
        await accept(index, audio);
      }
    });
    const request = (change: string) => {
      const texts = ['复用', change, '待补'];
      const voiceBatch = { provider: 'windows-sapi' as const, voice: '本机', lines: texts.map((text, index) => ({
        ordinal: index + 1, text, speaker: '旁白', voice: { rate: 0, pitch: 0 },
      })) };
      return { ...action, recordings: {}, voiceBatch, sheet: { ...action.sheet,
        shots: texts.map((text, i) => ({ ...action.sheet.shots[0]!, key: 's' + i,
          script: action.sheet.shots[0]!.script.replace('开场', '镜' + i).replace('开始了。', text) })) } };
    };
    try {
      const first = randomUUID(), next = randomUUID();
      await submit(first, request('旧稿'));
      expect(await settle(first)).toMatchObject({ status: 'failed', gaps: { missingRecordings: [3] } });
      await restart();
      await submit(next, { ...request('新稿'), reusePreparationOperationId: first });
      const result = await settle(next);
      expect(result, JSON.stringify(result)).toMatchObject({ delivery: 'editable-project' });
      expect(requests).toEqual([['复用', '旧稿', '待补'], ['新稿', '待补']]);
      const { project } = await new ProjectService().openReadOnly(result.projectRoot);
      expect(project.shots.map(shot => shot.dialogues[0]!.text)).toEqual(['复用', '新稿', '待补']);
    } finally { render.mockRestore(); }
  }, true);
});
