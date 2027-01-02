import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import type { IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { EpisodeProductionService } from '../../src/main/services/EpisodeProductionService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { ProjectService } from '../../src/main/services/ProjectService';
import { EpisodeCompileCreateCommand } from '../../src/shared/episode-production';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';

vi.mock('electron', () => ({ BrowserWindow: class {} }));

it('submits one large V2 native creation sheet from parameter file and persistent stream without duplicating the project', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-compile-staging-'));
  const output = path.join(root, 'output');
  await mkdir(output);
  let stop: Awaited<ReturnType<typeof startDesktopAutomation>> | undefined;
  async function start() {
    const shelf = createArsenalShelf(root);
    const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
    const audioProbe = new FFmpegAdapter({ ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' });
    const service = new EpisodeProductionService({ audioProbe } as unknown as ConstructorParameters<typeof EpisodeProductionService>[0]);
    stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, getWindow: () => null,
      userData: root, appVersion: 'test', cliFile: 'test', libraryShelf: shelf, episodeProduction: service });
    const descriptor = path.join(root, (await readdir(root)).find(name => name.startsWith('desktop-automation-'))!);
    const run = await desktopAutomationSocket(descriptor);
    const { data: { sessionId } } = await run('session.info');
    return { shelf, descriptor, run, sessionId };
  }
  try {
    const { shelf, descriptor, run, sessionId } = await start();
    await shelf.setAgentAccess(output, { level: 5 });
    const operationId = randomUUID();
    const names = Array.from({ length: 50 }, (_, i) => '镜头' + (i + 1));
    const texts = names.map(name => name + '的旁白' + '长'.repeat(455));
    const action = { kind: 'submit', parentDirectory: output, name: '整集长稿', media: {}, recordings: {},
      sheet: { version: 2, source: { key: 'long-episode', version: '1' }, operation: 'create',
        productionMode: 'draft', authorizationRefs: [], deliveryChecks: [],
        shots: names.map((name, i) => ({ key: 'shot-' + i, fidelity: 'script-cast',
          script: '镜头：' + name + '\n时长：5000ms\n对白：\n旁白：' + texts[i] })) } };
    const params = { mode: 'create', sessionId, operationId, action };
    expect(EpisodeCompileCreateCommand.safeParse({ name: 'episode.compile', ...params }).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(params))).toBeGreaterThan(64 * 1024);
    // The same upload owner must reject data under a different operation or
    // purpose, as well as corrupt, stale and incomplete creation envelopes.
    const bytes = Buffer.from(JSON.stringify(action));
    const digest = createHash('sha256').update(bytes).digest('hex');
    const chunks = Array.from({ length: Math.ceil(bytes.length / (24 * 1024)) }, (_, i) =>
      bytes.subarray(i * 24 * 1024, (i + 1) * 24 * 1024).toString('base64'));
    const invalidId = randomUUID();
    const scope = { sessionId, purpose: 'episode.compile.create' };
    const envelope = { session: scope, operationId: invalidId, digest, count: chunks.length };
    const part = (index: number) => ({ ...envelope, index, chunk: chunks[index]! });
    const staged = { ...params, operationId: invalidId, action: { kind: 'submit-staged', digest } };
    const reject = (name: string, value: object, code = 'INVALID_REQUEST') =>
      expect(run(name, value)).rejects.toMatchObject({ stdout: expect.stringContaining(code) });
    await reject('production.stage', part(1), 'UNAVAILABLE');
    expect(await run('production.stage', part(0))).toMatchObject({ data: { received: 1 } });
    await reject('episode.compile', staged); // incomplete
    await reject('episode.compile', { ...staged, operationId: randomUUID() });
    await reject('production.stage', { ...part(1), session: { ...scope, sessionId: randomUUID() } }, 'STALE_SESSION');
    await reject('production.stage', { ...part(1), session: { sessionId, projectId: randomUUID(), instanceId: 0 } });
    await reject('episode.compile', { ...staged, action: { ...action, sheet: { ...action.sheet, shots: action.sheet.shots.slice(0, 1) } } });
    await reject('production.stage', { ...part(0), chunk: Buffer.from('different').toString('base64') });
    for (let i = 1; i < chunks.length; i++) await run('production.stage', part(i));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000);
    try { await reject('episode.compile', staged); } finally { clock.mockRestore(); }
    const legacyId = randomUUID();
    await run('production.stage', { ...part(0), operationId: legacyId, session: { sessionId, projectId: randomUUID(), instanceId: 0 } });
    await reject('episode.compile', { ...staged, operationId: legacyId });
    const invalidBytes = Buffer.from([0xc3, 0x28]);
    const badId = randomUUID();
    const badDigest = createHash('sha256').update(invalidBytes).digest('hex');
    await run('production.stage', { session: scope, operationId: badId, count: 1, index: 0,
      digest: badDigest, chunk: invalidBytes.toString('base64') });
    await reject('episode.compile', { ...staged, operationId: badId, action: { kind: 'submit-staged', digest: badDigest } });
    const wrongId = randomUUID();
    await run('production.stage', { session: scope, operationId: wrongId, count: 1, index: 0,
      digest: 'f'.repeat(64), chunk: invalidBytes.toString('base64') });
    await reject('episode.compile', { ...staged, operationId: wrongId, action: { kind: 'submit-staged', digest: 'f'.repeat(64) } });
    expect(await readdir(output)).toEqual([]);

    const file = path.join(root, 'large.json');
    await writeFile(file, '\uFEFF' + JSON.stringify(params));
    const args = [path.resolve('scripts/panda-live.cjs'), '--session-file', descriptor];
    const client = spawn(process.execPath, [...args, 'mcp']);
    try {
      const lines = createInterface({ input: client.stdout })[Symbol.asyncIterator]();
      const send = (method: string, params: object, id?: number) =>
        client.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      const read = async (id: number) => {
        const reply = JSON.parse((await lines.next()).value);
        expect(reply).toMatchObject({ jsonrpc: '2.0', id });
        expect(JSON.stringify(reply)).not.toContain((JSON.parse(await readFile(descriptor, 'utf8'))).credential);
        return reply;
      };
      send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }, 0);
      expect((await read(0)).result).toMatchObject({ capabilities: { tools: {} }, protocolVersion: '2025-06-18' });
      const tool = { name: 'episode.build', arguments: params };
      send('tools/call', tool, 1);
      expect((await read(1)).error).toBeDefined();
      send('notifications/initialized', {});
      send('tools/list', {}, 2);
      expect((await read(2)).result.tools).toContainEqual(expect.objectContaining({ name: 'episode.build' }));
      send('tools/call', tool); // A notification must never execute a write.
      send('tools/call', { name: 'production.stage' }, 3);
      send('tools/call', { name: 'session.info', arguments: { ...params, name: 'episode.compile' } }, 4);
      send('tools/call', { ...tool, name: 'episode.patch' }, 5);
      for (const id of [3, 4, 5]) expect((await read(id)).error).toMatchObject({ code: -32602 });
      expect(await readdir(output)).toEqual([]);
      send('tools/call', tool, 6);
      expect(JSON.parse((await read(6)).result.content[0].text)).toMatchObject({ ok: true });
      send('tools/call', { name: 'session.info' }, 7);
      expect(JSON.parse((await read(7)).result.content[0].text)).toMatchObject({ ok: true, data: { sessionId } });
    } finally { client.stdin.end(); client.kill(); }
    const submitted = JSON.parse((await promisify(execFile)(process.execPath, [...args, 'episode.compile', '--params-file', file])).stdout);
    expect(submitted).toMatchObject({ ok: true });
    const status = () => run('episode.compile', { ...params, action: { kind: 'status' } });
    await vi.waitFor(async () => expect((await status()).data.status).not.toBe('running'), { timeout: 5000 });
    const first = (await status()).data;
    expect(first, JSON.stringify(first)).toMatchObject({ status: 'completed', shotCount: 50 });
    const project = await new ProjectService().openReadOnly(first.projectRoot);
    expect(project.project.shots.map(shot => shot.name)).toEqual(names);
    expect(project.project.shots.flatMap(shot => shot.dialogues.map(line => line.text))).toEqual(texts);
    const prior = await readFile(path.join(first.projectRoot, 'project.json'));
    for (const mode of ['stream', 'stdin'] as const) {
      const stream = spawn(process.execPath, [...args, ...(mode === 'stream' ? ['stream'] : ['episode.compile', '-'])]);
      try {
        const lines = createInterface({ input: stream.stdout })[Symbol.asyncIterator]();
        if (mode === 'stream') stream.stdin.end(JSON.stringify({ id: 'same', timings: true, command: { name: 'episode.compile', ...params } }) + '\n');
        else {
          const input = Buffer.from('\uFEFF' + JSON.stringify(params));
          const split = input.indexOf(Buffer.from('整集长稿')) + 1;
          stream.stdin.write(input.subarray(0, split));
          stream.stdin.end(input.subarray(split));
        }
        const reply = await lines.next();
        expect(reply.done).toBe(false);
        expect(JSON.parse(reply.value)).toMatchObject(mode === 'stream' ? { id: 'same', result: { ok: true }, timing: { stageRequests: 1 } } : { ok: true });
        await new Promise<void>(resolve => { if (stream.exitCode !== null) resolve(); else stream.once('exit', () => resolve()); });
        await vi.waitFor(async () => expect((await status()).data.status).toBe('completed'), { timeout: 5000 });
      } finally { if (stream.exitCode === null) stream.kill(); }
    }
    await vi.waitFor(async () => expect((await status()).data.status).toBe('completed'), { timeout: 5000 });
    expect((await status()).data.projectId).toBe(first.projectId);
    expect(await readFile(path.join(first.projectRoot, 'project.json'))).toEqual(prior);
    expect(await readdir(output)).toEqual(['整集长稿.pandastage']);

    // The staged input must reach the same durable admission as the inline
    // request. A fresh service can query the original ID before any upload,
    // replay its exact original action, and refuse a changed destination.
    const formal = EpisodeCompileCreateCommand.parse({ name: 'episode.compile', ...params });
    const originalHash = createHash('sha256').update(JSON.stringify(formal.action)).digest('hex');
    const receipt = await readFile(first.receiptPath);
    expect(JSON.parse(receipt.toString('utf8'))).toMatchObject({ operationId, hash: originalHash });
    await stop?.();
    stop = undefined;
    const restarted = await start();
    expect(restarted.sessionId).not.toBe(sessionId);
    const restartedParams = { ...params, sessionId: restarted.sessionId };
    const restartedStatus = () => restarted.run('episode.compile', { ...restartedParams, action: { kind: 'status' } });
    expect((await restartedStatus()).data).toMatchObject({ status: 'completed', projectId: first.projectId, projectRoot: first.projectRoot });
    const restartedArgs = [path.resolve('scripts/panda-live.cjs'), '--session-file', restarted.descriptor, 'episode.compile', '--params-file', file];
    await writeFile(file, JSON.stringify(restartedParams));
    const replay = JSON.parse((await promisify(execFile)(process.execPath, restartedArgs)).stdout);
    expect(replay).toMatchObject({ ok: true, data: { status: 'completed', projectId: first.projectId } });
    await writeFile(file, JSON.stringify({ ...restartedParams, action: { ...action, name: '禁止重复创建' } }));
    const conflict = JSON.parse((await promisify(execFile)(process.execPath, restartedArgs)).stdout);
    expect(conflict).toMatchObject({ ok: true, data: { status: 'conflict' } });
    expect((await restartedStatus()).data).toMatchObject({ status: 'completed', projectId: first.projectId });
    expect(await readdir(output)).toEqual(['整集长稿.pandastage']);
    expect(await readFile(path.join(first.projectRoot, 'project.json'))).toEqual(prior);
    expect(await readFile(first.receiptPath)).toEqual(receipt);
  } finally {
    await stop?.();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
