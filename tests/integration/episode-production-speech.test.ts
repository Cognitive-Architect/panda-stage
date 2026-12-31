import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { CharacterService } from '../../src/domain';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import * as castService from '../../src/main/services/EpisodeCastService';
import { EpisodeProductionService } from '../../src/main/services/EpisodeProductionService';
import { IncrementalTtsService } from '../../src/main/services/IncrementalTtsService';
import { ProductionCacheManager } from '../../src/main/services/ProductionCacheManager';
import { ProjectService } from '../../src/main/services/ProjectService';
import * as windowsVolume from '../../src/main/services/windows-volume';
import type { EpisodeSheet } from '../../src/shared/episode-production';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';

vi.mock('electron', () => ({ BrowserWindow: class {} }));
const speech = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: speech.spawn,
}));

// Distinct synthetic PCM bytes (no installed voice, no online service), with
// different measured durations so swapped ordinals cannot appear valid.
function wave(ordinal: number) {
  const size = (800 + ordinal * 80) * 2;
  const bytes = Buffer.alloc(size + 44);
  bytes.write('RIFF'); bytes.writeUInt32LE(size + 36, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(size, 40); bytes.writeInt16LE(ordinal + 1, 44);
  return bytes;
}

it('uses exact local speech requests once and maps their native recordings to each shot on reopened delivery', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-episode-speech-'));
  const sources = path.join(directory, 'sources'), output = path.join(directory, 'output');
  await mkdir(sources); await mkdir(output);
  const source = path.join(sources, 'actor.fla'), background = path.join(sources, 'background.png');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR/0AAAAASUVORK5CYII=', 'base64');
  await writeFile(source, 'synthetic actor source'); await writeFile(background, png);
  const locality = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockResolvedValue('local');
  // FLA rendering is outside this ticket; the assembled actor fixture still
  // uses real project creation, character service and locally owned bytes.
  const cast = vi.spyOn(castService, 'assembleT01Actor').mockImplementation(async input => {
    const created = await new ProjectService().create(input.projectRoot, { name: input.name });
    const assetId = randomUUID(), relativePath = 'assets/' + assetId + '.png';
    await writeFile(path.join(created.projectRoot, relativePath), png);
    const project = new CharacterService().create({ ...created.project, assets: [{ id: assetId, kind: 'image', name: '演员图',
      mimeType: 'image/png', relativePath, width: 1, height: 1, usage: 'uncategorized', keywords: [] }] }, {
      name: input.name, expressions: [{ name: '默认', assetId }],
    });
    const characterId = project.characters[0]!.id;
    const { assets, animations, characters, voiceProfiles } = project;
    return { project, projectRoot: created.projectRoot, revision: 0, characterId, actionIds: {}, expressionIds: {}, poses: {}, mouthPartId: randomUUID(),
      receipt: { name: input.name, sourceSha256: '0'.repeat(64), sampledFirstFrame: [], partCount: 0, elapsedMs: 0 },
      delta: { assets, animations, characters, voiceProfiles } };
  });
  const payloads: { directory: string; voice: string; lines: { text: string; rate: number; pitch: number }[] }[] = [];
  speech.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), { end: (value: string) => {
      const payload = JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as typeof payloads[number];
      payloads.push(payload);
      void Promise.all(payload.lines.map((_, index) => writeFile(path.join(payload.directory, index + '.wav'), wave(index))))
        .then(() => child.emit('close', 0), error => child.emit('error', error));
    } }) });
    return child;
  });
  const shelf = createArsenalShelf(directory);
  const service = () => new EpisodeProductionService({ audioProbe: { probeAudioFile: async () => { throw Error('fixture PCM needs no external probe'); } } } as unknown as ConstructorParameters<typeof EpisodeProductionService>[0]);
  const start = async () => {
    const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
    const stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, getWindow: () => null, userData: directory,
      appVersion: 'test', cliFile: 'test', libraryShelf: shelf, episodeProduction: service() });
    const descriptor = (await readdir(directory)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(directory, descriptor));
    const { data: { sessionId } } = await run('session.info');
    return { stop, run, sessionId };
  };
  let connection: Awaited<ReturnType<typeof start>> | undefined;
  try {
    await shelf.setAgentAccess(sources, { level: 4 }); await shelf.setAgentAccess(output, { level: 5 });
    const shared = { text: '同文', speaker: 'a', voice: { rate: 1, pitch: 2 } };
    const variants = [shared, { ...shared, speaker: 'b' }, { ...shared, voice: { rate: 2, pitch: 2 } },
      { ...shared, thought: true }, { ...shared, thought: false }, { ...shared, text: '另文' }, shared];
    const sheet: EpisodeSheet = { version: 1, name: '配音复用', voice: '本地', faceLibraryPath: source,
      cast: ['a', 'b'].map(role => ({ name: '角色' + role, role, sourcePath: source, poses: { stand: '站' } })),
      media: { bg: background }, shots: variants.map((row, index) => ({ ...row, id: String(index), title: '镜' + index,
        pauseMs: 250, background: 'bg', actors: [], camera: [{ at: 0, zoom: 1, x: 960, y: 540 }] })) };
    // Same approved parent after restart: the unchanged clip survives, only the new reading is synthesized.
    const cacheOptions = { rootDir: path.join(directory, 'voice-cache'), allowTempDirForTests: true };
    const render = async (spokenText: string, scope: string) => {
      const temp = await mkdtemp(path.join(directory, 'take-'));
      const batch = { ...sheet, shots: [sheet.shots[0]!, { ...sheet.shots[1]!, spokenText }] };
      return IncrementalTtsService.renderWindowsBatch(batch, temp, new ProductionCacheManager(cacheOptions), scope, () => {}, async lines => {
        expect(lines.at(-1)?.text).toBe(spokenText);
        for (const [index] of lines.entries()) await writeFile(path.join(temp, index + '.wav'), wave(index + 1));
      });
    };
    expect((await render('第一次', 'A')).requestCount).toBe(2);
    expect((await render('第一次', 'A')).requestCount).toBe(0);
    expect((await render('改读', 'A')).requestCount).toBe(1);
    expect((await render('改读', 'B')).requestCount).toBe(2);
    const partial = await mkdtemp(path.join(directory, 'partial-'));
    await expect(IncrementalTtsService.renderWindowsBatch(sheet, partial, new ProductionCacheManager(cacheOptions), 'C',
      () => {}, async () => {
        await writeFile(path.join(partial, '0.wav'), wave(0));
        throw Error('interrupted');
      })).rejects.toThrow('interrupted');
    expect((await render('改读', 'C')).requestCount).toBe(1);
    connection = await start();
    const operationId = randomUUID();
    const submit = () => connection!.run('episode.produce', { operationId, sessionId: connection!.sessionId,
      action: { kind: 'submit', parentDirectory: output, sheet } });
    const status = () => connection!.run('episode.produce', { operationId, sessionId: connection!.sessionId, action: { kind: 'status' } });
    await submit();
    await vi.waitFor(async () => expect((await status()).data.status).not.toBe('running'), { timeout: 6000 });
    expect((await status()).data).toMatchObject({ status: 'completed', shotCount: 7 });
    expect(payloads).toHaveLength(1);
    expect(payloads[0]!.lines).toEqual(variants.slice(0, 4).map(row => ({ text: row.text, ...row.voice }))
      .concat({ text: '另文', ...shared.voice }));
    const root = (await status()).data.projectRoot as string;
    const { project } = await new ProjectService().openReadOnly(root);
    const receipt = JSON.parse(await readFile(path.join(root, 'episode-receipt.json'), 'utf8'));
    const expectedOrdinals = [0, 1, 2, 3, 0, 4, 0];
    const assets = new Map(project.assets.map(asset => [asset.id, asset]));
    const clipIds = new Set<string>();
    for (const [index, shot] of project.shots.entries()) {
      const dialogue = shot.dialogues[0]!, clip = shot.audioClips.find(row => row.id === dialogue.audioClipId)!;
      const asset = assets.get(clip.assetId)!;
      expect(asset.kind).toBe('audio');
      expect(await readFile(path.join(root, asset.relativePath))).toEqual(wave(expectedOrdinals[index]!));
      expect(asset.sha256).toBe(createHash('sha256').update(wave(expectedOrdinals[index]!)).digest('hex'));
      expect(clip.endMs - clip.startMs).toBe(100 + 10 * expectedOrdinals[index]!);
      expect(receipt.shots[index]).toMatchObject({ key: String(index), shotId: shot.id, dialogueId: dialogue.id, voiceId: asset.id,
        voiceRequestOrdinal: expectedOrdinals[index] });
      clipIds.add(clip.id);
    }
    expect(clipIds.size).toBe(7);
    expect(receipt.voiceBatch).toEqual({ source: 'windows-sapi', locale: 'zh-CN', format: 'wav', lineCount: 7, requestCount: 5, reusedLineCount: 2 });
    expect(project.shots[0]!.dialogues[0]!.characterId).not.toBe(project.shots[1]!.dialogues[0]!.characterId);
    expect(project.shots[3]!.dialogues[0]!.voiceContext).toBe('thought');
    // Fresh owner / reconnect, same receipt and original operation: no new
    // local speech dispatch. It is an existing project, not an online recovery.
    await connection.stop(); connection = await start();
    const crossKind = await connection.run('episode.compile', { mode: 'create', operationId, sessionId: connection.sessionId,
      action: { kind: 'submit', name: '另一份工程', parentDirectory: output, media: {}, recordings: {},
        sheet: { version: 2, source: { key: 'legacy-cross-kind', version: '1' }, operation: 'create',
          productionMode: 'draft', authorizationRefs: [], deliveryChecks: [],
          shots: [{ key: 'first', fidelity: 'script-cast', script: '镜头：另一份\n时长：1800ms' }] } } });
    expect(crossKind).toMatchObject({ data: { status: 'conflict' } });
    await submit();
    await vi.waitFor(async () => expect((await status()).data).toMatchObject({ status: 'completed', phase: '复用' }), { timeout: 6000 });
    expect(payloads).toHaveLength(1);
    expect(await readdir(output)).toEqual(['配音复用.pandastage']);
    // The already-published original may be manually moved while the
    // service is stopped. A new process cannot infer safe retry from absence.
    await connection.stop(); connection = undefined;
    const moved = path.join(output, '保留原工程.pandastage');
    await rename(root, moved);
    connection = await start();
    expect(await submit()).toMatchObject({ data: { status: 'unknown' } });
    expect(payloads).toHaveLength(1);
    expect(await readdir(output)).toEqual(['保留原工程.pandastage']);
    // Lost acknowledgement after the real native publish cannot be
    // mistaken for a failure which occurred before the publication call.
    const uncertainId = randomUUID();
    const uncertainOutput = path.join(output, '发布后保留.pandastage');
    const uncertainAction = { kind: 'submit', parentDirectory: output, sheet: { ...sheet, name: '发布回执中断', shots: [sheet.shots[0]!] } };
    const submitUncertain = () => connection!.run('episode.produce', { operationId: uncertainId, sessionId: connection!.sessionId,
      action: uncertainAction });
    const statusUncertain = () => connection!.run('episode.produce', { operationId: uncertainId, sessionId: connection!.sessionId,
      action: { kind: 'status' } });
    const realPublish = ProjectService.prototype.publishEpisode;
    const publish = vi.spyOn(ProjectService.prototype, 'publishEpisode').mockImplementationOnce(async function (this: ProjectService, ...args) {
      const saved = await realPublish.apply(this, args);
      await rename(saved.projectRoot, uncertainOutput);
      throw Object.assign(Error('simulated lost delivery acknowledgement'), { code: 'EIO' });
    });
    try {
      expect(await submitUncertain()).toMatchObject({ data: { status: 'running' } });
      await vi.waitFor(async () => expect(await statusUncertain()).toMatchObject({ data: { status: 'failed' } }), { timeout: 6000 });
      expect(payloads).toHaveLength(2);
      expect((await new ProjectService().openReadOnly(uncertainOutput)).project.shots).toHaveLength(1);
      const record = JSON.parse(await readFile(path.join(directory, 'production-recovery', 'episode-compile', uncertainId + '.json'), 'utf8'));
      expect(record).not.toHaveProperty('legacyRetryable');
      await connection.stop(); connection = await start();
      expect(await submitUncertain()).toMatchObject({ data: { status: 'unknown' } });
      expect(payloads).toHaveLength(2);
      expect(new Set(await readdir(output))).toEqual(new Set(['保留原工程.pandastage', '发布后保留.pandastage']));
    } finally { publish.mockRestore(); }

    // Same contents, same output name, different order. The old ticket cannot
    // claim the new project, even though its receipt matches its own files.
    const replacementId = randomUUID();
    const replacement = (action: object) => connection!.run('episode.produce', {
      operationId: replacementId, sessionId: connection!.sessionId, action,
    });
    await replacement({ kind: 'submit', parentDirectory: output, sheet });
    await vi.waitFor(async () => expect(await replacement({ kind: 'status' })).toMatchObject({
      data: { status: 'completed' },
    }), { timeout: 6000 });
    const replacementProject = (await new ProjectService().openReadOnly(root)).project;
    expect(replacementProject.id).not.toBe(project.id);
    await connection.stop(); connection = await start();
    await submit();
    await vi.waitFor(async () => expect((await status()).data.status).not.toBe('running'));
    expect((await status()).data).toMatchObject({ status: 'failed' });
    expect(payloads).toHaveLength(3);
    expect((await new ProjectService().openReadOnly(moved)).project.id).toBe(project.id);
    expect((await new ProjectService().openReadOnly(root)).project.id).toBe(replacementProject.id);

    const movedId = randomUUID();
    const lateMove = vi.spyOn(ProjectService.prototype, 'publishEpisode').mockImplementationOnce(async function (this: ProjectService, ...args) {
      const saved = await realPublish.apply(this, args);
      await rename(saved.projectRoot, path.join(output, '外部移走.pandastage'));
      return saved;
    });
    try {
      const order = (action: object) => connection!.run('episode.produce', {
        operationId: movedId, sessionId: connection!.sessionId, action,
      });
      const request = { ...uncertainAction, sheet: { ...uncertainAction.sheet, name: '交付时移走' } };
      await order(request);
      await vi.waitFor(async () => expect((await order({ kind: 'status' })).data.status).not.toBe('running'), { timeout: 6000 });
      expect(await order({ kind: 'status' })).toMatchObject({ data: { status: 'failed' } });
      expect(await order(request)).toMatchObject({ data: { status: 'unknown' } });
      expect(payloads).toHaveLength(4);
    } finally { lateMove.mockRestore(); }
  } finally {
    await connection?.stop(); shelf.close(); cast.mockRestore(); locality.mockRestore(); speech.spawn.mockReset();
    await rm(directory, { recursive: true, force: true });
  }
});
