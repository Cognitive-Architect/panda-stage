import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMain } from 'electron';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSourceGraphicFixture, placeGraphicLayer, SOURCE_CIRCLE_PATH } from '../helpers/nativeGraphicProject';
import { CharacterService, isFlaGraphicDefinition, LayerService, ProjectSchema } from '../../src/domain';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { ActorPosePreviewRequired } from '../../src/main/services/FlaGraphicInstanceCommitService';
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

function nativeDrawing() {
  const graphic = buildSourceGraphicFixture().project.animations[0]!;
  if (!isFlaGraphicDefinition(graphic)) throw Error();
  const frame = graphic.frames[0]!;
  delete frame.assetId; delete frame.sha256; frame.drawMode = 'structure';
  const nodes = graphic.structure!.frames[0]!.layers[0]!.nodes;
  nodes.splice(2);
  for (const node of nodes) if (node.type === 'opaque') {
    node.authored = 'native'; delete node.fallbackAssetId;
  }
  return graphic;
}

type Scenario = 'legacy' | 'interrupted' | 'baseline' | 'partial' | 'media-conflict' | 'animation-conflict' | 'damaged';
/** Keep one real restart fixture per scenario. Each phase is a separate
 * product behavior with the ordinary deadline; the next phase uses the
 * exact previous durable result rather than rebuilding or mocking it. */
async function* productionScenario(mode: Scenario): AsyncGenerator<string, void, void> {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-episode-speech-')));
  const sources = path.join(directory, 'sources'), output = path.join(directory, 'output');
  await mkdir(sources); await mkdir(output);
  const source = path.join(sources, 'actor.fla'), background = path.join(sources, 'background.png');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR/0AAAAASUVORK5CYII=', 'base64');
  await writeFile(source, 'synthetic actor source'); await writeFile(background, png);
  const locality = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockResolvedValue('local');
  // FLA rendering is outside this ticket; the assembled actor fixture still
  // uses real project creation, character service and locally owned bytes.
  let failSecond = false, parallel = false;
  let holdSecond: Promise<void> | undefined;
  let onResume: (() => Promise<void>) | undefined;
  const cast = vi.spyOn(castService, 'assembleT01Actor').mockImplementation(async input => {
    if (input.name === '角色b') await onResume?.();
    if (failSecond && input.name === '角色b') {
      await holdSecond;
      throw new ActorPosePreviewRequired({ kind: 'fla.inspect.preview', sourceSha256: 'a'.repeat(64), symbol: '站',
        candidateId: 'stand', frameIndex: 0, frameCount: 30 });
    }
    const created = await new ProjectService().create(input.projectRoot, { name: input.name });
    const assetId = randomUUID(), relativePath = 'assets/' + assetId + '.png';
    await writeFile(path.join(created.projectRoot, relativePath), png);
    const project = new CharacterService().create({ ...created.project, assets: [{ id: assetId, kind: 'image', name: '演员图',
      mimeType: 'image/png', sha256: createHash('sha256').update(png).digest('hex'), relativePath, width: 1, height: 1, usage: 'uncategorized', keywords: [] }] }, {
      name: input.name, expressions: [{ name: '默认', assetId }],
    });
    const characterId = project.characters[0]!.id;
    const animationId = randomUUID(), actionId = randomUUID(), sha256 = createHash('sha256').update(png).digest('hex');
    project.animations.push({ id: animationId, name: input.name + '站姿', durationMs: 100,
      source: { basename: 'actor.png', sha256, renderTargetId: 'pose', targetKind: 'unknown', targetName: '站姿',
        startFrameIndex: 0, endFrameIndex: 0, sourceFps: 10, canvas: { width: 1, height: 1 },
        anchor: { x: 0, y: 0 }, documentCanvas: { width: 1, height: 1 } },
      frames: [{ ordinal: 0, sourceFrameIndex: 0, assetId, sha256, sourceViewport: { x: 0, y: 0, width: 1, height: 1 },
        offset: { x: 0, y: 0 }, startMs: 0, durationMs: 100, createdBySequenceImport: false }] });
    if (mode === 'partial' && input.name === '角色a') project.animations[0] = { ...nativeDrawing(), id: animationId };
    project.characters[0]!.actions = [{ id: actionId, name: '站', animationId,
      placement: { offsetX: 0, offsetY: 0, scale: 1 } }];
    const { assets, animations, characters, voiceProfiles } = project;
    return { project, projectRoot: created.projectRoot, revision: 0, characterId, actionIds: { stand: actionId }, expressionIds: { 默认: project.characters[0]!.expressions![0]!.id },
      poses: { stand: { animationId, actionId, width: 1, height: 1, bounds: { x: 0, y: 0, width: 1, height: 1 },
        placement: { scale: 1, offsetX: 0, offsetY: 0 } } }, mouthPartId: randomUUID(),
      receipt: { name: input.name, sourceSha256: createHash('sha256').update('synthetic actor source').digest('hex'), sampledFirstFrame: [], partCount: 0, elapsedMs: 0 },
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
  const service = () => new EpisodeProductionService({
    structureFiles: true,
    createActorSession: parallel ? () => ({ close() {} }) : undefined,
    audioProbe: { probeAudioFile: async () => { throw Error('fixture PCM needs no external probe'); } } } as unknown as ConstructorParameters<typeof EpisodeProductionService>[0]);
  const start = async () => {
    const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
    const episodeProduction = service();
    const stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, getWindow: () => null, userData: directory,
      appVersion: 'test', cliFile: 'test', libraryShelf: shelf, episodeProduction });
    const descriptor = (await readdir(directory)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(directory, descriptor));
    const { data: { sessionId } } = await run('session.info');
    // The status response may precede final background ownership cleanup.
    // Settle that actual owner before closing/reopening its SQLite shelf.
    return { async stop() { await episodeProduction.pendingExecution; stop(); },
      settle: async () => { await episodeProduction.pendingExecution; }, run, sessionId };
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
    yield 'setup';
    if (mode === 'baseline') {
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
    yield 'reuses exact speech cache across render and restart';
    connection = await start();
    const operationId = randomUUID();
    const submit = () => connection!.run('episode.produce', { operationId, sessionId: connection!.sessionId,
      action: { kind: 'submit', parentDirectory: output, sheet } });
    const status = () => connection!.run('episode.produce', { operationId, sessionId: connection!.sessionId, action: { kind: 'status' } });
    await submit();
    await vi.waitFor(async () => expect((await status()).data.status).not.toBe('running'), { timeout: 6000 });
    expect((await status()).data, JSON.stringify((await status()).data)).toMatchObject({ status: 'completed', shotCount: 7 });
    expect(payloads).toHaveLength(1);
    expect(payloads[0]!.lines).toEqual(variants.slice(0, 4).map(row => ({ text: row.text, ...row.voice }))
      .concat({ text: '另文', ...shared.voice }));
    const root = (await status()).data.projectRoot as string;
    const opened = await new ProjectService({ structureFiles: true, onTrialOpen: () => undefined }).openReadOnly(root);
    expect(opened.upgradeSourceVersion).toBeUndefined();
    const { project } = opened;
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
    yield 'maps distinct local recordings to all seven saved shots';
    // Fresh owner / reconnect, same receipt and original operation: no new
    // local speech dispatch. It is an existing project, not an online recovery.
    await connection.stop(); connection = await start();
    // A local video belongs to the delivery even though cross-project import excludes videos.
    const relativePath = 'assets/local.mp4', videoId = randomUUID();
    const bytes = Buffer.from('local-video-fixture');
    await writeFile(path.join(root, relativePath), bytes);
    const video = { id: videoId, kind: 'video', name: 'video', relativePath, mimeType: 'video/mp4',
      sha256: createHash('sha256').update(bytes).digest('hex'), width: 32, height: 32, durationMs: 1000,
      videoTiming: { codec: 'h264', timeBase: { numerator: 1, denominator: 24 }, startTick: 0, endTick: 24,
        presentationTicks: Array.from({ length: 24 }, (_, i) => i), hasAudio: false } };
    const extra = { ...project.shots[0]!.layers.find(layer => layer.source.kind === 'asset')!,
      id: randomUUID(), name: 'Video', source: { kind: 'video', assetId: videoId, playbackMode: 'play-once' } };
    await new ProjectService({ structureFiles: true }).save(root, ProjectSchema.parse({
      ...project, assets: [...project.assets, video],
      shots: project.shots.map((shot, i) => i === 0 ? { ...shot, layers: [...shot.layers, extra] } : shot),
    }), 2);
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
    yield 'replays exact operation and rejects cross-kind reuse';
    // The already-published original may be manually moved while the
    // service is stopped. A new process cannot infer safe retry from absence.
    await connection.stop(); connection = undefined;
    const moved = path.join(output, '保留原工程.pandastage');
    await rename(root, moved);
    connection = await start();
    expect(await submit()).toMatchObject({ data: { status: 'unknown' } });
    expect(payloads).toHaveLength(1);
    expect(await readdir(output)).toEqual(['保留原工程.pandastage']);
    yield 'refuses new publication after the original is moved';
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

    yield 'retains uncertain native publication and its recovery receipt';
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
    yield 'publishes an independent replacement order';
    expect(replacementProject.id).not.toBe(project.id);
    await connection.stop(); connection = await start();
    await submit();
    await vi.waitFor(async () => expect((await status()).data.status).not.toBe('running'));
    expect((await status()).data).toMatchObject({ status: 'failed' });
    expect(payloads).toHaveLength(3);
    expect((await new ProjectService().openReadOnly(moved)).project.id).toBe(project.id);
    expect((await new ProjectService().openReadOnly(root)).project.id).toBe(replacementProject.id);

    yield 'rejects old operation against its replacement';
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
    yield 'retains uncertainty after the publication directory moves';

    return;
    }
    parallel = true; connection = await start();
    const retryId = randomUUID();
    const music = path.join(sources, 'music.wav');
    await writeFile(music, wave(3));
    const onlyA = path.join(sources, 'onlyA.png');
    await writeFile(onlyA, await readFile('tests/fixtures/assets/熊猫 图片.png'));
    const retrySheet = { ...sheet, name: '分人续做', music: 'music', media: { ...sheet.media, music, onlyA },
      shots: [{ ...sheet.shots[1]!, id: '0', actors: [{ role: 'b', pose: 'stand', expression: '默认', x: 960, floor: 540, height: 100 }] },
        { ...sheet.shots[0]!, background: 'onlyA', actors: [{ role: 'a', pose: 'stand', expression: '默认', x: 960, floor: 540, height: 100 }] }] };
    if (mode !== 'damaged') {
    const retry = (action: object) => connection!.run('episode.produce', {
      operationId: retryId, sessionId: connection!.sessionId, action,
    });
    const submitRetry = () => retry({ kind: 'submit', parentDirectory: output, sheet: retrySheet });
    cast.mockClear(); failSecond = true;
    const checkpoint = path.join(directory, 'production-recovery', 'episode-compile', retryId + '.json');
    let early!: Buffer;
    let release!: () => void;
    holdSecond = new Promise(resolve => { release = resolve; });
    try {
      await submitRetry();
      await vi.waitFor(async () => expect((await retry({ kind: 'status' })).data).toMatchObject({
        status: 'running', actorDrafts: [{ role: 'a' }],
      }), { timeout: 6000 });
      early = await readFile(checkpoint);
      expect(JSON.parse(early.toString())).toMatchObject({ legacyRetryable: true, actorDrafts: [{ index: 0 }] });
    } finally { release(); }
    yield 'records a durable actor before the other assembly finishes';
    await vi.waitFor(async () => expect((await retry({ kind: 'status' })).data,
      JSON.stringify((await retry({ kind: 'status' })).data)).toMatchObject({
      status: 'failed', failedActors: ['b'], actorDrafts: [{ role: 'a' }], partialDraft: { shots: ['0'] },
      actorPreviews: [{ role: 'b', kind: 'fla.inspect.preview', sourceSha256: 'a'.repeat(64), symbol: '站',
        candidateId: 'stand', frameIndex: 0, frameCount: 30 }],
    }), { timeout: 6000 });
    yield 'publishes the isolated valid shot and retains the failed actor preview';
    if (mode === 'interrupted') {
      // Replay exactly the checkpoint that was durable while B was blocked.
      await connection.stop();
      await writeFile(checkpoint, early);
      failSecond = false;
      connection = await start();
      // A second interruption while B is being retried must retain the
      // very same durable recovery record for A, not consume its marker.
      let resumed: Buffer | undefined;
      onResume = async () => { resumed = await readFile(checkpoint); };
      await submitRetry();
      await vi.waitFor(async () => expect((await retry({ kind: 'status' })).data).toMatchObject({
        status: 'completed',
      }), { timeout: 6000 });
      expect(cast.mock.calls.map(([input]) => input.name)).toEqual(['角色a', '角色b', '角色b']);
      expect(resumed).toEqual(early);
      expect(JSON.parse(await readFile(checkpoint, 'utf8'))).not.toHaveProperty('legacyRetryable');
      yield 'resumes the interrupted operation without consuming the prior actor checkpoint early';
      const root = path.join(output, retrySheet.name + '.pandastage');
      const service = new ProjectService({ structureFiles: true });
      const { project } = await service.open(root);
      const voice = project.assets.find(row => row.id === project.shots[0]!.audioClips.find(clip =>
        clip.id === project.shots[0]!.dialogues[0]!.audioClipId)!.assetId)!;
      const audioPath = path.join(root, voice.relativePath);
      await rename(audioPath, audioPath + '.away');
      await connection.stop(); connection = await start();
      await submitRetry(); await connection.settle();
      const absent = (await retry({ kind: 'status' })).data;
      expect(absent).toMatchObject({ status: 'failed', message: expect.stringContaining(voice.relativePath) });
      expect(absent.message).toContain(project.shots[0]!.name);
      await rename(audioPath + '.away', audioPath);
      yield 'refuses replay with a missing physical recording and identifies its shot';
      const graphic = nativeDrawing();
      const placed = placeGraphicLayer({ ...project, animations: [...project.animations, graphic] }, project.shots[0]!.id, graphic.id);
      const adjusted = new LayerService().updateFlaGraphicInstanceTransform(placed.project, project.shots[0]!.id,
        placed.layerId, 0, [...SOURCE_CIRCLE_PATH], { a: 1, b: 0, c: 0, d: 1, tx: 30, ty: 5 });
      await service.save(root, adjusted, 1);
      const manifest = JSON.parse(await readFile(path.join(root, 'project.json'), 'utf8'));
      const dep = manifest.structureFiles.dependencies.find((item: {type: string}) => item.type === 'structure');
      const file = path.join(root, 'structures', dep.sha256 + '.json');
      await rename(file, file + '.away');
      await connection.stop(); connection = await start();
      await submitRetry();
      await vi.waitFor(async () => expect((await retry({ kind: 'status' })).data).toMatchObject({
        status: 'failed', message: expect.stringContaining(dep.sha256),
      }));
      expect((await retry({ kind: 'status' })).data.message).toContain(project.shots[0]!.name);
      await rename(file + '.away', file);
      yield 'rejects reuse with a missing required drawing and identifies its shot';
      const override = manifest.structureFiles.dependencies.find((item: {type: string}) =>
        item.type === 'flaGraphicInstanceTransformOverrides');
      const adjustment = path.join(root, 'structures', override.sha256 + '.json');
      await rename(adjustment, adjustment + '.away');
      await submitRetry();
      await vi.waitFor(async () => expect((await retry({ kind: 'status' })).data).toMatchObject({
        status: 'failed', message: expect.stringContaining(override.sha256),
      }));
      await rename(adjustment + '.away', adjustment);
      yield 'rejects reuse with a missing instance override';
      await submitRetry();
      await vi.waitFor(async () => expect((await retry({ kind: 'status' })).data).toMatchObject({
        status: 'completed', phase: '复用',
      }));
      yield 'replays the original after both dependencies return';
      return;
    }
    const partialFolder = (await retry({ kind: 'status' })).data.partialDraft.folder;
    const ready = await new ProjectService().openReadOnly(path.join(output, partialFolder));
    expect(ready.project.shots).toHaveLength(1);
    const partialFile = path.join(ready.projectRoot, 'project.json');
    const edited = JSON.parse(await readFile(partialFile, 'utf8'));
    expect(edited.structureFiles.version).toBe(1);
    edited.shots[0].name = '导演手改';
    await writeFile(partialFile, JSON.stringify(edited));
    expect(ready.project.shots[0]!.dialogues[0]!.characterId).toBe(ready.project.characters[0]!.id);
    // An operation ID must not expose a private source candidate after L4 is withdrawn.
    await shelf.setAgentAccess(sources, { level: 3 });
    expect((await retry({ kind: 'status' })).data).not.toHaveProperty('actorPreviews');
    await shelf.setAgentAccess(sources, { level: 4 });
    expect((await retry({ kind: 'status' })).data.actorPreviews).toHaveLength(1);
    const folder = (await retry({ kind: 'status' })).data.actorDrafts[0].folder;
    const draft = await new ProjectService().openReadOnly(path.join(output, folder));
    expect(draft.project.characters[0]!.name).toBe('角色a');
    if (mode === 'legacy') {
      // Match 5be8288b exactly: actor and stable project digest only. The
      // operation checkpoint pins these receipt bytes, not the new labels.
      await connection.stop();
      const file = path.join(draft.projectRoot, 'episode-receipt.json');
      const { actor, projectDigest } = JSON.parse(await readFile(file, 'utf8'));
      const legacy = JSON.stringify({ actor, projectDigest });
      await writeFile(file, legacy);
      const prior = JSON.parse(await readFile(checkpoint, 'utf8'));
      prior.actorDrafts[0].digest = createHash('sha256').update(legacy).digest('hex');
      await writeFile(checkpoint, JSON.stringify(prior));
      connection = await start();
    }
    if (mode === 'partial' || mode === 'legacy') {
      const edit = new ProjectService();
      const { project } = await edit.open(draft.projectRoot);
      if (mode === 'partial') project.animations[0]!.name = '导演改动画名';
      project.characters[0]!.actions![0]!.name = '导演改动作名';
      await edit.save(draft.projectRoot, project, 1);
    }
    await connection.stop(); connection = await start(); failSecond = false;
    const priorPayloadCount = payloads.length;
    // The original file used only by the already completed shot is now absent.
    // The saved approved local copy remains part of the partial project.
    const movedOnlyA = path.join(sources, 'moved-onlyA.png');
    await rename(onlyA, movedOnlyA);
    yield 'preserves director shot edits and checks revoked preview access';
    if (mode === 'partial') {
      await shelf.setAgentAccess(sources, { level: 3 });
      await submitRetry();
      await vi.waitFor(async () => expect((await retry({ kind: 'status' })).data).toMatchObject({
        status: 'failed', message: 'AGENT_ACCESS_REQUIRED_L4',
      }));
      expect(payloads.length).toBe(priorPayloadCount);
      await shelf.setAgentAccess(sources, { level: 4 });
      yield 'rejects resume without current source permission';
      const service = new ProjectService({ structureFiles: true });
      const { project } = await service.open(ready.projectRoot);
      const graphic = project.animations[0]!;
      const placed = placeGraphicLayer(project, project.shots[0]!.id, graphic.id);
      const adjusted = new LayerService().updateFlaGraphicInstanceTransform(placed.project, project.shots[0]!.id,
        placed.layerId, 0, [...SOURCE_CIRCLE_PATH], { a: 1, b: 0, c: 0, d: 1, tx: 37, ty: 5 });
      await service.save(ready.projectRoot, adjusted, 1);
      const previous = await readFile(partialFile, 'utf8');
      const override = JSON.parse(previous).structureFiles.dependencies.find((item: { type: string }) =>
        item.type === 'flaGraphicInstanceTransformOverrides');
      const adjustment = path.join(ready.projectRoot, 'structures', override.sha256 + '.json');
      await rename(adjustment, adjustment + '.away');
      await submitRetry(); await connection.settle();
      const gap = (await retry({ kind: 'status' })).data;
      expect(gap).toMatchObject({ status: 'failed', message: expect.stringContaining(override.sha256) });
      expect(gap.message).toContain('导演手改');
      expect(await readFile(partialFile, 'utf8')).toBe(previous);
      expect(payloads.length).toBe(priorPayloadCount);
      await rename(adjustment + '.away', adjustment);
      yield 'rejects missing retained instance adjustment before resuming the other actor';
    }
    if (mode === 'legacy') {
      const file = path.join(draft.projectRoot, 'project.json');
      const renamed = await readFile(file, 'utf8');
      const changed = JSON.parse(renamed);
      changed.characters[0].actions[0].placement.offsetX += 7;
      const unproven = JSON.stringify(changed);
      await writeFile(file, unproven);
      await submitRetry(); await connection.settle();
      const paused = (await retry({ kind: 'status' })).data;
      expect(paused).toMatchObject({ status: 'failed', message: expect.stringContaining('角色a') });
      expect(await readFile(file, 'utf8')).toBe(unproven);
      expect(cast.mock.calls.filter(([input]) => input.name === '角色a')).toHaveLength(1);
      await writeFile(file, renamed);
      yield 'preserves ambiguous old actor edits and names the actor without rebuilding';
    }
    if (mode === 'media-conflict') {
    await writeFile(music, wave(4));
    await submitRetry();
    await vi.waitFor(async () => expect((await retry({ kind: 'status' })).data).toMatchObject({
      status: 'failed', message: '分镜草稿与待拍镜头共用素材版本不同，请核对原稿。',
    }), { timeout: 6000 });
    expect((await readdir(output)).includes(retrySheet.name + '.pandastage')).toBe(false);
    await writeFile(music, wave(3));
    yield 'rejects the changed shared media version before publication';
    }
    if (mode === 'animation-conflict') {
    const animation = edited.animations.find((row: { id: string }) => row.id === ready.project.animations[0]!.id);
    expect(animation).toBeDefined();
    const originalName = animation.name;
    animation.name = '导演改动作';
    await writeFile(partialFile, JSON.stringify(edited));
    await submitRetry();
    await vi.waitFor(async () => expect((await retry({ kind: 'status' })).data).toMatchObject({
      status: 'failed', message: '分镜草稿动作结构或共享覆写有变化，请核对原稿。',
    }), { timeout: 6000 });
    expect(JSON.parse(await readFile(partialFile, 'utf8')).animations[0].name).toBe('导演改动作');
    animation.name = originalName;
    await writeFile(partialFile, JSON.stringify(edited));
    yield 'rejects an incompatible retained animation without discarding its edit';
    }
    const resumePayloadCount = payloads.length;
    const admitted = await submitRetry();
    expect(admitted.data, JSON.stringify(admitted.data)).toMatchObject({ status: 'running' });
    yield 'admits the original retry after the exact prerequisite returns';
    // The actual owner exposes its execution promise, already drained at
    // teardown. Do not hammer the authorization-bearing status route while
    // the operation is verifying and installing its files.
    await connection.settle();
    const settled = (await retry({ kind: 'status' })).data;
    expect(settled, JSON.stringify(settled)).toMatchObject({ status: 'completed' });
    expect(cast.mock.calls.map(([input]) => input.name)).toEqual(['角色a', '角色b', '角色b']);
    expect(payloads.slice(resumePayloadCount).flatMap(row => row.lines)).toHaveLength(1);
    expect(payloads.at(-1)!.lines[0]!.text).toBe(retrySheet.shots[0]!.text);
    yield 'settles only the remaining actor and dialogue';
    await rename(movedOnlyA, onlyA);
    const final = await new ProjectService().openReadOnly(path.join(output, retrySheet.name + '.pandastage'));
    expect(final.project.characters.map(c => c.name)).toEqual(['角色a', '角色b']);
    if (mode === 'partial') {
      expect(final.project.shots[1]!.layers.some(layer =>
        Object.values(layer.flaGraphicInstanceTransformOverrides?.[0] ?? {}).some(matrix => matrix.tx === 37) &&
        !layer.missingOverrideFiles?.length)).toBe(true);
      expect(final.project.animations[0]!.name).toBe('导演改动画名');
      expect(final.project.characters[0]!.actions![0]!.name).toBe('导演改动作名');
    }
    if (mode === 'legacy') expect(final.project.characters[0]!.actions![0]!.name).toBe('导演改动作名');
    expect(final.project.characters[0]!.id).toBe(draft.project.characters[0]!.id);
    expect(final.project.shots[0]!.dialogues[0]!.characterId).toBe(final.project.characters[1]!.id);
    expect(final.project.shots[1]!.dialogues[0]!.characterId).toBe(final.project.characters[0]!.id);
    expect(final.project.shots[0]!.id).not.toBe(ready.project.shots[0]!.id);
    expect(final.project.shots[1]!.id).toBe(ready.project.shots[0]!.id);
    expect(final.project.shots[1]!.name).toBe('导演手改');
    expect(final.project.shots[1]!.audioClips[0]!.assetId).toBe(ready.project.shots[0]!.audioClips[0]!.assetId);
    const priorBgm = final.project.shots[0]!.audioClips.filter(clip => clip.role === 'bgm');
    const nextBgm = final.project.shots[1]!.audioClips.filter(clip => clip.role === 'bgm');
    expect(priorBgm.length).toBeGreaterThan(0); expect(nextBgm.length).toBeGreaterThan(0);
    const musicDuration = final.project.assets.find(asset => asset.id === nextBgm[0]!.assetId);
    if (musicDuration?.kind !== 'audio') throw Error('missing BGM');
    expect(nextBgm[0]!.offsetMs).toBe(priorBgm.reduce((sum, clip) => sum + clip.endMs - clip.startMs, 0) % musicDuration.durationMs!);
    expect((await retry({ kind: 'status' })).data.throughPublicationMs).toBeGreaterThanOrEqual(0);
    yield 'resumes only the failed role and preserves original recordings, timing and edits';
    return;
    }
    const interrupted = randomUUID();
    const damaged = (action: object) => connection!.run('episode.produce', { operationId: interrupted,
      sessionId: connection!.sessionId, action });
    const repeat = () => damaged({ kind: 'submit', parentDirectory: output, sheet: { ...retrySheet, name: '草稿缺件' } });
    failSecond = true;
    await repeat();
    await connection.settle();
    expect((await damaged({ kind: 'status' })).data).toMatchObject({
      status: 'failed', failedActors: ['b'], actorDrafts: [{ role: 'a' }], partialDraft: { shots: ['0'] },
    });
    const oldFolder = (await damaged({ kind: 'status' })).data.actorDrafts[0].folder;
    const stale = await new ProjectService().openReadOnly(path.join(output, oldFolder));
    const broken = path.join(stale.projectRoot, stale.project.assets[0]!.relativePath);
    await writeFile(broken, 'damaged');
    failSecond = false;
    await connection.stop(); connection = await start();
    yield 'retains the completed actor draft, then damages its physical source for restart';
    await repeat();
    await vi.waitFor(async () => expect((await damaged({ kind: 'status' })).data).toMatchObject({
      status: 'failed', preservedDrafts: [{ role: 'a', folder: oldFolder }],
    }), { timeout: 6000 });
    expect(await readFile(broken, 'utf8')).toBe('damaged');
    expect((await readdir(output)).includes('草稿缺件.pandastage')).toBe(false);
    expect((await damaged({ kind: 'status' })).data.message).toContain('分镜草稿动作结构或共享覆写有变化');
    yield 'rejects incomplete recovery while preserving the damaged actor draft';
  } finally {
    await connection?.stop(); shelf.close(); cast.mockRestore(); locality.mockRestore(); speech.spawn.mockReset();
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 40 });
  }
}
const initialPartial = ['records a durable actor before the other assembly finishes',
  'publishes the isolated valid shot and retains the failed actor preview'];
const partialSetup = [...initialPartial, 'preserves director shot edits and checks revoked preview access'];
const resume = ['admits the original retry after the exact prerequisite returns',
  'settles only the remaining actor and dialogue',
  'resumes only the failed role and preserves original recordings, timing and edits'];
const phases: Record<Scenario, readonly string[]> = {
  interrupted: [...initialPartial, 'resumes the interrupted operation without consuming the prior actor checkpoint early',
    'refuses replay with a missing physical recording and identifies its shot',
    'rejects reuse with a missing required drawing and identifies its shot', 'rejects reuse with a missing instance override',
    'replays the original after both dependencies return'],
  baseline: ['reuses exact speech cache across render and restart',
    'maps distinct local recordings to all seven saved shots', 'replays exact operation and rejects cross-kind reuse',
    'refuses new publication after the original is moved', 'retains uncertain native publication and its recovery receipt',
    'publishes an independent replacement order', 'rejects old operation against its replacement',
    'retains uncertainty after the publication directory moves'],
  legacy: [...partialSetup, 'preserves ambiguous old actor edits and names the actor without rebuilding', ...resume],
  partial: [...partialSetup, 'rejects resume without current source permission',
    'rejects missing retained instance adjustment before resuming the other actor', ...resume],
  'media-conflict': [...partialSetup, 'rejects the changed shared media version before publication', ...resume],
  'animation-conflict': [...partialSetup, 'rejects an incompatible retained animation without discarding its edit', ...resume],
  damaged: ['retains the completed actor draft, then damages its physical source for restart',
    'rejects incomplete recovery while preserving the damaged actor draft'],
};
for (const [mode, steps] of Object.entries(phases) as [Scenario, readonly string[]][]) {
  describe.sequential(mode, () => {
    let scenario: AsyncGenerator<string, void, void> | undefined;
    let completed = 0, running = false, failed = false;
    const advance = async (index: number) => {
      if (running || failed || completed !== index) throw Error('Previous scenario phase did not complete.');
      running = true;
      try {
        expect(await scenario!.next()).toEqual({ done: false, value: steps[index] });
        completed++;
      } catch (error) {
        failed = true;
        throw error;
      } finally { running = false; }
    };
    beforeAll(async () => {
      scenario = productionScenario(mode);
      expect(await scenario.next()).toEqual({ done: false, value: 'setup' });
    }, 5000);
    // A focused -t can omit earlier test cases. Replay only those missing
    // prerequisites, with identical assertions and the normal hook deadline
    // per behavior. Never retry a phase that actually failed or timed out.
    for (const [index] of steps.entries()) {
      beforeEach(async ({ task, onTestFailed }) => {
        onTestFailed(() => { failed = true; });
        if (index < steps.indexOf(task.name) && completed <= index) await advance(index);
      }, 5000);
    }
    for (const [index, title] of steps.entries()) {
      it(title, async () => { await advance(index); });
    }
    afterAll(async () => {
      // Always drain the real native owner before the next fixture opens;
      // on success, also detect an accidentally omitted phase.
      try {
        if (scenario && completed === steps.length) expect((await scenario.next()).done).toBe(true);
      } finally {
        await scenario?.return();
        scenario = undefined;
      }
    }, 5000);
  });
}
