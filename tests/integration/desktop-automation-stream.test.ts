import { opacityPreviewStore } from '../../src/renderer/stores/opacityPreviewStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough, Writable } from 'node:stream';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import * as desktopLayerKeys from '../../src/renderer/shell/desktopAutomationLayerKeyframe';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { recordRetainedOcclusionPicture } from '../../src/domain/services/ReviewMarkService';
import { readRigidOcclusionContour } from '../../src/main/ipc/desktop-automation-occlusion-contour';
import { inspectGripSlip } from '../../src/domain/services/GripSlipCheckService';
import { editShotTake, listShotTakes, preserveShotTakes } from '../../src/domain/services/ShotTakeService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { LayerMotionService, ShotService } from '../../src/domain';
import { stableReceiptJson } from '../../src/domain/scene/stable-receipt-json';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';
import { applyActionRecipe, ProjectSchema, saveActionRecipe, CharacterNodeMotionService, CharacterBoneService, type Project } from '../../src/domain';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { buildProject, IDS } from '../unit/domain/testProject';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createDesktopFrameObservationJobs } from '../../src/main/ipc/desktop-automation-frame-observation';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { createDirectorReviewStore } from '../../src/main/ipc/desktop-automation-director';
import { createDesktopAutomationSeries } from '../../src/main/ipc/desktop-automation-series';
import type { DesktopSeriesCommand, SeriesPerformanceSearchRow } from '../../src/shared/desktop-automation-series-api';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';
import { ProjectService } from '../../src/main/services/ProjectService';
import { DESKTOP_AUTOMATION_PROTOCOL, DesktopAutomationRendererRequestSchema, type DesktopAutomationRendererRequest, type DesktopAutomationResult } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';

async function readJsonLine(lines: AsyncIterator<string>) {
  const next = await lines.next();
  if (next.done || typeof next.value !== 'string') throw new Error('The desktop stream closed before its reply.');
  return JSON.parse(next.value);
}

it('reads a fragmented UTF-8 command, then a complete command on the same connection', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-fragments-'));
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, getWindow: () => null,
    userData: dir, cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: 'stream-fragments' });
  try {
    const name = (await readdir(dir)).find(entry => entry.startsWith('desktop-automation-'))!;
    const { port, credential } = JSON.parse(await readFile(path.join(dir, name), 'utf8'));
    const socket = createConnection({ host: '127.0.0.1', port });
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    const id = randomUUID();
    const nextId = randomUUID();
    const frame = (requestId: string, command: object) => Buffer.from(JSON.stringify({
      protocol: DESKTOP_AUTOMATION_PROTOCOL, credential, stream: { id: requestId }, command,
    }) + '\n');
    try {
      const packet = frame(id, { name: 'library.search', roots: [dir], search: '中文' });
      const split = packet.indexOf(Buffer.from('中文')) + 1;
      socket.write(packet.subarray(0, split));
      await new Promise(resolve => setTimeout(resolve, 15));
      socket.write(packet.subarray(split, -1));
      await new Promise(resolve => setTimeout(resolve, 15));
      socket.write(packet.subarray(-1));
      expect(await readJsonLine(lines)).toMatchObject({ id, result: { ok: true } });
      socket.write(frame(nextId, { name: 'session.info', wireRequestId: id }));
      const receipt = await readJsonLine(lines);
      expect(receipt).toMatchObject({ id: nextId, result: { ok: true, data: {
        wireReceipt: { command: 'library.search', state: 'replied', ok: true },
      } } });
      expect(JSON.stringify(receipt)).not.toContain('中文');
      expect(JSON.stringify(receipt)).not.toContain('panda-stream-fragments');
      socket.write(frame(randomUUID(), { name: 'session.info', wireRequestId: randomUUID() }));
      expect(await readJsonLine(lines)).toMatchObject({ result: { ok: true, data: { wireReceipt: { state: 'unknown' } } } });
      const operationId = randomUUID();
      const envelope = { protocol: DESKTOP_AUTOMATION_PROTOCOL, credential, stream: { id: randomUUID() },
        command: { name: 'production.stage', session: { sessionId: receipt.result.data.sessionId, purpose: 'episode.compile.create' },
          operationId, digest: 'f'.repeat(64), index: 0, count: 2, chunk: 'YWJj' }, continuation: ['ZGVm'] };
      const payload = Buffer.from(JSON.stringify(envelope));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(payload.length);
      socket.write(length.subarray(0, 1));
      await new Promise(resolve => setTimeout(resolve, 10));
      socket.write(Buffer.concat([length.subarray(1), payload.subarray(0, -1)]));
      await new Promise(resolve => setTimeout(resolve, 10));
      socket.write(payload.subarray(-1));
      expect(await readJsonLine(lines)).toMatchObject({ id: envelope.stream.id, result: { ok: true, data: { received: 2, status: 'ready' } } });
      socket.write(frame(randomUUID(), { name: 'session.info' }));
      expect(await readJsonLine(lines)).toMatchObject({ result: { ok: true } });
      socket.write(Buffer.from([0, 0, 0, 0]));
      expect(await readJsonLine(lines)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    } finally {
      socket.destroy();
    }
  } finally {
    stop();
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps a correlated CLI connection, refreshes bound revisions and refuses to follow a changed Project', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-'));
  const projectId = randomUUID();
  const shotId = randomUUID();
  let instanceId = 12, revision = 4, accepted = 0;
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 3 };
  const sender = { id: 7, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const command = request.command;
    const session = { projectId, instanceId, sessionId: request.sessionId };
    if (command.name === 'query') {
      setImmediate(() => ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame },
        { requestId: request.requestId, result: { ok: true, data: { session, revision } } }));
      return;
    }
    if (command.name === 'state') throw new Error('Editor dispatch channel closed.');
    if (command.name !== 'shot.rename') throw new Error('Unexpected editor command');
    const matches = command.session.instanceId === instanceId && command.session.projectId === projectId;
    if (matches) {
      expect(command.expectedRevision).toBe(revision);
      revision++;
      if (++accepted === 2) instanceId++;
    }
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, {
      requestId: request.requestId, result: matches ? { ok: true, data: { revision } }
        : { ok: false, code: 'STALE_SESSION', message: 'The active Project instance changed.' },
    });
  } };
  const cli = path.resolve('scripts/panda-live.cjs');
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: cli, userData: dir, appVersion: 'stream-test',
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const file = path.join(dir, (await readdir(dir))[0]!);
    const frames = [
      { id: 'query', timings: true, command: { name: 'query', target: { kind: 'project' } } },
      { id: 'bind', timings: true, command: { name: 'bind', projectId, instanceId: 12 } },
      ...[1, 2, 3, 4].map(n => ({ id: 'edit-' + n, useBoundProject: true, command: { name: 'shot.rename', shotId, title: '镜头 ' + n } })),
      { id: 'main-only', timings: true, command: { name: 'session.info' } },
      { id: 'without-renderer-receipt', timings: true, command: { name: 'state' } },
    ];
    const lines = await new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, [cli, '--session-file', file, 'stream'], (error, stdout) => error ? reject(error) : resolve(stdout));
      child.stdin!.end(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n');
    });
    const results = lines.trim().split('\n').map(line => JSON.parse(line));
    expect(results.map(row => row.id)).toEqual(frames.map(frame => frame.id));
    expect(results[0]).toMatchObject({ result: { ok: true }, timing: { reusedConnection: false, connectMs: expect.any(Number),
      mainMs: expect.any(Number), discoveryMs: expect.any(Number), startupToReadyMs: expect.any(Number),
      mainAuthenticateMs: expect.any(Number), mainDispatchMs: expect.any(Number), rendererRoundTripMs: expect.any(Number),
      mainReceiptMs: expect.any(Number) } });
    const cold = results[0].timing;
    expect(cold.startupToReadyMs).toBeGreaterThanOrEqual(cold.discoveryMs);
    expect(cold.elapsedMs).toBeGreaterThanOrEqual(cold.connectMs);
    expect(cold.beforeRendererMs).toBeCloseTo(cold.mainAuthenticateMs + cold.mainDispatchMs, 8);
    expect(cold.mainMs).toBeCloseTo(cold.beforeRendererMs + cold.rendererRoundTripMs + cold.mainReceiptMs, 8);
    expect(results[1]).toMatchObject({ result: { ok: true }, timing: { reusedConnection: true } });
    expect(results[1].timing).not.toHaveProperty('connectMs');
    expect(results[1].timing).not.toHaveProperty('startupToReadyMs');
    expect(results[2]).toMatchObject({ result: { ok: true, data: { revision: 5 } } });
    expect(results[3]).toMatchObject({ result: { ok: true, data: { revision: 6 } } });
    expect(results[4]).toMatchObject({ result: { ok: false, code: 'STALE_SESSION' } });
    expect(results[5]).toMatchObject({ result: { ok: false, code: 'CLI_ERROR' } });
    expect(results[2].timing).not.toHaveProperty('mainAuthenticateMs');
    expect(results[6]).toMatchObject({ result: { ok: true }, timing: { mainAuthenticateMs: expect.any(Number) } });
    expect(results[6].timing).not.toHaveProperty('rendererRoundTripMs');
    expect(results[7]).toMatchObject({ result: { ok: false, code: 'UNAVAILABLE' }, timing: { rendererAwaitMs: expect.any(Number) } });
    expect(results[7].timing).not.toHaveProperty('rendererRoundTripMs');
    expect(results[7].timing).not.toHaveProperty('mainReceiptMs');
    expect(accepted).toBe(2);
  } finally {
    close();
    await rm(dir, { force: true, recursive: true });
  }
});

async function openWire(dir: string, dispatch: (request: DesktopAutomationRendererRequest) => DesktopAutomationResult | Promise<DesktopAutomationResult> | undefined,
  exportJobs?: NonNullable<Parameters<typeof startDesktopAutomation>[0]['exportJobs']>, ready = () => true,
  readLiveProjectSnapshot?: Parameters<typeof startDesktopAutomation>[0]['readLiveProjectSnapshot'],
  seriesContinuity?: Parameters<typeof startDesktopAutomation>[0]['seriesContinuity'],
  directorReviews?: Parameters<typeof startDesktopAutomation>[0]['directorReviews'],
  frameObservation?: Parameters<typeof startDesktopAutomation>[0]['frameObservation'],
  extra: Pick<Parameters<typeof startDesktopAutomation>[0], 'readStill' | 'projectChangeEvents'> = {}) {
  const prior = await readdir(dir);
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 3 };
  const sender = { id: 7, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const result = dispatch(request);
    if (result) void Promise.resolve(result).then(result => ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE,
      { sender, senderFrame }, { requestId: request.requestId, result }));
  } };
  const stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: path.resolve('scripts/panda-live.cjs'),
    userData: dir, appVersion: 'stream-test', exportJobs, readLiveProjectSnapshot, seriesContinuity, directorReviews, frameObservation, ...extra,
    getWindow: () => ready() ? ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow : null });
  const filename = (await readdir(dir)).find(file => !prior.includes(file))!;
  const rehearsal = (command: unknown, trusted = true) => ipc.handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL)![1](
    { sender, senderFrame: trusted ? senderFrame : { routingId: -1 } }, command);
  const observationControl = (command: unknown) => ipc.handle.mock.calls.find(([channel]) =>
    channel === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_OBSERVATION_CONTROL)![1]({ sender, senderFrame }, command);
  const changed = () => ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_CHANGED, { sender, senderFrame });
  return { stop, changed, file: path.join(dir, filename), rehearsal, observationControl, sessionId: filename.slice('desktop-automation-'.length, -'.json'.length) };
}

it('probes the shipped Windows launcher without resolving installed Node or inheriting Electron probe modes', () => {
  const require = createRequire(import.meta.url);
  const { packagedProbeEnvironment } = require('../../scripts/verify-installed-automation-stream.cjs') as {
    packagedProbeEnvironment(env: Record<string, string>, launcher: string, sessionFile?: string): Record<string, string>;
  };
  const launcher = 'C:/Panda Stage/resources/automation/panda-live.cmd';
  const sessionFile = 'C:/Test Session/session.json';
  const isolated = packagedProbeEnvironment({
    SystemRoot: 'C:\\Windows', Path: 'C:\\Program Files\\nodejs', PATH: 'C:\\another-node',
    NODE_OPTIONS: '--require=probe.cjs', Node_Path: 'C:\\external', ELECTRON_RUN_AS_NODE: '1',
    TEMP: 'C:\\Windows\\Temp',
  }, launcher, sessionFile);
  expect(isolated).toEqual({
    SystemRoot: 'C:\\Windows', TEMP: 'C:\\Windows\\Temp', PATH: 'C:\\Windows\\System32;C:\\Windows',
    PANDA_STREAM_PROBE_LAUNCHER: launcher, PANDA_STREAM_PROBE_SESSION: sessionFile,
  });
  expect(packagedProbeEnvironment({ SystemRoot: 'C:\\Windows', PANDA_STREAM_PROBE_SESSION: 'stale' }, launcher))
    .not.toHaveProperty('PANDA_STREAM_PROBE_SESSION');
});

it('returns two correlated replies before EOF through the packaged bootstrap and waits for a clean exit', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda installed stream '));
  const require = createRequire(import.meta.url);
  const { verifyStream } = require('../../scripts/verify-installed-automation-stream.cjs') as {
    verifyStream(child: ReturnType<typeof spawn>): Promise<object>;
  };
  const projectId = randomUUID();
  const wire = await openWire(dir, ({ command, sessionId }) => {
    expect(command).toMatchObject({ name: 'query', target: { kind: 'project' } });
    return { ok: true, data: { session: { sessionId, projectId, instanceId: 3 }, revision: 4 } };
  });
  try {
    // Emulate only Electron's startup services; run packaged bootstrap code,
    // bundled CLI, stdin/stdout streams and the authenticated local wire.
    const launcher = path.join(dir, 'app-bootstrap.cjs');
    const bootstrap = path.resolve('scripts/panda-stage-bootstrap.cjs');
    const cli = path.resolve('scripts/panda-live.cjs');
    await writeFile(launcher, `
      const { readFileSync } = require('node:fs');
      const { runInNewContext } = require('node:vm');
      const resourcesPath = __dirname;
      const args = ['Panda Stage.exe', '--panda-stage-cli', '--', ...process.argv.slice(2)];
      const imports = id => {
        if (id === 'electron') return { app: { isPackaged: true, exit: code => process.exit(code) } };
        if (id === 'node:path') return require(id);
        if (id === require('node:path').join(resourcesPath, 'automation', 'panda-live.cjs')) return require(${JSON.stringify(cli)});
        throw new Error('Unexpected bootstrap import');
      };
      runInNewContext(readFileSync(${JSON.stringify(bootstrap)}, 'utf8'), {
        require: imports, process: { argv: args, resourcesPath }, console,
      });
    `);
    const child = spawn(process.execPath, [launcher, '--session-file', wire.file, 'stream'], { stdio: ['pipe', 'pipe', 'ignore'] });
    expect(await verifyStream(child)).toEqual({
      replies: [
        { id: 'session-a', ok: true, stdinOpen: true, reusedConnection: false },
        { id: 'project-b', ok: true, stdinOpen: true, reusedConnection: true },
      ],
      exitCode: 0,
    });
  } finally {
    wire.stop();
    await rm(dir, { force: true, recursive: true });
  }
}, 20_000);

it('accepts a cold verification only for the launcher-started, ready desktop with no Project', async () => {
  const { verifyColdStream } = createRequire(import.meta.url)('../../scripts/verify-installed-automation-stream.cjs') as {
    verifyColdStream(launch: (mode: 'sessions' | 'stream') => ReturnType<typeof spawn>): Promise<object>;
  };
  // These are deliberately fake launcher receipts. The startup state machine
  // and the Windows release/installer itself are separate verification layers.
  const launch = (kind: 'cold' | 'already-live' | 'reused' | 'different-session' | 'open-project') => {
    const invocations: string[] = [];
    const run = verifyColdStream(mode => {
      invocations.push(mode);
      const fixture = mode === 'sessions'
        ? "console.log(JSON.stringify({ok:true,data:{sessions:" + (kind === 'already-live' ? '[{sessionId:"running"}]' : '[]') + "}}));"
        : `
          const assert = require('node:assert/strict');
          const input = require('node:readline').createInterface({input:process.stdin});
          const identity = { sessionId: 'local-fixture', protocol: ${DESKTOP_AUTOMATION_PROTOCOL}, appVersion: 'test' };
          let read = 0;
          input.on('line', (line) => {
            const request = JSON.parse(line);
            assert.deepEqual(request.command, ++read === 1 ? { name: 'session.info' } :
              { name: 'capabilities', prefix: 'state', limit: 1 });
            const data = read === 1 ? { ...identity, stream: true, editorReady: true } : {
              ...identity, sessionId: ${JSON.stringify(kind === 'different-session' ? 'another-session' : 'local-fixture')},
              commands: [{ name: 'state', registered: true, availability: ${JSON.stringify(kind === 'open-project'
                ? { status: 'available' } : { status: 'blocked', reason: 'NO_PROJECT' })} }],
            };
            const timing = { reusedConnection: read === 2,
              ...(read === 1 ? { startupToReadyMs: 103, startedEditor: ${JSON.stringify(kind === 'reused' ? false : true)} } : {}) };
            console.log(JSON.stringify({ id: request.id, result: { ok: true, data }, timing }));
          });
          input.on('close', () => assert.equal(read, 2));
        `;
      return spawn(process.execPath, ['-e', fixture], { stdio: ['pipe', 'pipe', 'ignore'] });
    });
    return { run, invocations };
  };
  const cold = launch('cold');
  await expect(cold.run).resolves.toEqual({ noLiveSessionsAtPreflight: true, startedEditor: true, editorReady: true,
    openedProject: false, startupToReadyMs: 103, exitCode: 0, replies: [
      { id: 'session-a', ok: true, stdinOpen: true, reusedConnection: false },
      { id: 'capability-b', ok: true, stdinOpen: true, reusedConnection: true },
    ] });
  expect(cold.invocations).toEqual(['sessions', 'stream']);
  const active = launch('already-live');
  await expect(active.run).rejects.toThrow('requires no live desktop session');
  expect(active.invocations).toEqual(['sessions']);
  await expect(launch('reused').run).rejects.toThrow('did not prove it started this editor');
  await expect(launch('different-session').run).rejects.toThrow('identity changed');
  await expect(launch('open-project').run).rejects.toThrow('no Project opened');
}, 20_000);

it.skipIf(process.platform === 'darwin')('cold starts MCP on first tool use without waiting for a visible editor', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'panda-mcp-worker-'));
  const dir = path.join(home, 'Panda Stage');
  await mkdir(dir);
  vi.stubEnv('APPDATA', home);
  vi.stubEnv('XDG_CONFIG_HOME', home);
  const { runDesktopAutomationCli } = createRequire(import.meta.url)('../../scripts/panda-live.cjs');
  let worker: Awaited<ReturnType<typeof openWire>> | undefined;
  const start = vi.fn(async () => {
    worker = await openWire(dir, () => undefined, undefined, () => false);
    return process.pid;
  });
  const input = new PassThrough(), output = new PassThrough();
  const reader = createInterface({ input: output });
  const lines = reader[Symbol.asyncIterator]();
  try {
    const run = runDesktopAutomationCli(['mcp'], output, input, start, async () => ({ close() {} }));
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }) + '\n');
    expect(await readJsonLine(lines)).toMatchObject({ id: 0, result: { capabilities: { tools: {} } } });
    expect(start).not.toHaveBeenCalled();
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    input.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'session.info' } }) + '\n');
    const reply = await readJsonLine(lines);
    expect(start).toHaveBeenCalledExactlyOnceWith('episode-worker');
    expect(JSON.parse(reply.result.content[0].text)).toMatchObject({ ok: true,
      data: { sessionId: worker!.sessionId, processId: process.pid, editorReady: false } });
    expect(await run).toBe(0);
  } finally {
    input.end();
    reader.close();
    worker?.stop();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'darwin')('cold starts only the unqualified bundled stream and reuses the live editor on the next invocation', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'panda-stream-start-'));
  const dir = path.join(home, 'Panda Stage');
  await mkdir(dir);
  vi.stubEnv('APPDATA', home);
  vi.stubEnv('XDG_CONFIG_HOME', home);
  const { runDesktopAutomationCli } = createRequire(import.meta.url)('../../scripts/panda-live.cjs') as {
    runDesktopAutomationCli(args: string[], output: Writable, input: PassThrough, start: () => Promise<number>,
      acquireStartupGate?: () => Promise<{ close(): void } | undefined>): Promise<number>;
  };
  let stopper: (() => void) | undefined, ready = false, onProbe: (() => void) | undefined;
  const signal = () => {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  };
  const exposed = signal();
  const start = vi.fn(async () => {
    // Leave both a no-descriptor window and an advertised-but-not-ready window.
    await new Promise(resolve => setTimeout(resolve, 25));
    const wire = await openWire(dir, ({ sessionId }) => ({ ok: true, data: { session: { sessionId } } }), undefined, () => { onProbe?.(); return ready; });
    stopper = wire.stop;
    exposed.resolve();
    return process.pid;
  });
  // Windows uses the real named pipe; Linux shell sandbox denies Unix-domain listens.
  let held = false;
  const mockGate = async () => {
    if (held) return undefined;
    held = true;
    return { close: () => { held = false; } };
  };
  const readRun = async (args: string[], streaming = false) => {
    const input = new PassThrough(), output = new PassThrough();
    const reader = createInterface({ input: output });
    const lines = reader[Symbol.asyncIterator]();
    const run = runDesktopAutomationCli(args, output, input, start, process.platform === 'win32' ? undefined : mockGate);
    try {
      if (!streaming) {
        const response = await readJsonLine(lines);
        expect(await run).toBe(1);
        return response;
      }
      const responses = [];
      for (const [id, command] of [['one', { name: 'session.info' }], ['two', { name: 'query', target: { kind: 'project' } }]]) {
        input.write(JSON.stringify({ id, command, timings: true }) + '\n');
        const response = await readJsonLine(lines);
        expect(input.writableEnded).toBe(false);
        expect(response, JSON.stringify(response)).toMatchObject({ id, result: { ok: true }, timing: { reusedConnection: id === 'two' } });
        responses.push(response);
      }
      expect(responses[1].result.data.session.sessionId).toBe(responses[0].result.data.sessionId);
      input.end();
      expect(await run).toBe(0);
      return responses;
    } finally { input.end(); reader.close(); output.destroy(); }
  };
  try {
    expect(await readRun(['--session', randomUUID(), 'stream'])).toMatchObject({ ok: false, code: 'SESSION_REQUIRED' });
    expect(await readRun(['stream', '{}'])).toMatchObject({ ok: false, code: 'CLI_ERROR' });
    expect(start).not.toHaveBeenCalled();
    const parallel = Promise.all([readRun(['stream'], true), readRun(['stream'], true)]);
    await Promise.race([exposed.promise, parallel.then(() => { throw new Error('Streams returned before editor launch'); })]);
    const whileStarting = readRun(['stream'], true);
    const observed = await Promise.race([whileStarting.then(() => 'premature'), new Promise(resolve => setTimeout(() => resolve('waiting'), 300))]);
    ready = true;
    expect(observed).toBe('waiting');
    const [concurrent, joining] = await Promise.all([parallel, whileStarting]);
    const starters = [...concurrent, joining].filter(replies => replies[0].timing.startedEditor === true);
    expect(starters).toHaveLength(1);
    expect(starters[0]![1].timing).not.toHaveProperty('startedEditor');
    const reused = await readRun(['stream'], true);
    expect(reused[0].timing).not.toHaveProperty('startedEditor');
    expect(start).toHaveBeenCalledTimes(1);
    const other = await openWire(dir, () => { throw new Error('ambiguous selection must not dispatch'); });
    try {
      expect(await readRun(['stream'])).toMatchObject({ ok: false, code: 'SESSION_REQUIRED' });
      expect(start).toHaveBeenCalledTimes(1);
    } finally { other.stop(); }

    ready = false;
    const waitingProbe = signal();
    onProbe = waitingProbe.resolve;
    const pendingWarm = readRun(['stream']);
    await waitingProbe.promise;
    // Let the authenticated starting-session response arrive before replacing it.
    await new Promise(resolve => setTimeout(resolve, 35));
    stopper?.();
    stopper = undefined;
    const replacement = await openWire(dir, () => { throw new Error('do not adopt a replacement'); });
    try {
      expect(await pendingWarm).toMatchObject({ ok: false, code: 'STALE_SESSION' });
      expect(start).toHaveBeenCalledTimes(1);
    } finally { replacement.stop(); }
  } finally {
    stopper?.();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}, 20_000);

it.skipIf(process.platform === 'darwin')('waits for a slow packaged session before starting or choosing an editor', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'panda-stream-slow-'));
  const dir = path.join(home, 'Panda Stage');
  await mkdir(dir);
  vi.stubEnv('APPDATA', home);
  vi.stubEnv('XDG_CONFIG_HOME', home);
  const { runDesktopAutomationCli } = createRequire(import.meta.url)('../../scripts/panda-live.cjs');
  const start = vi.fn(async () => { throw new Error('The existing editor is still active.'); });
  const sessionId = randomUUID();
  const result = { ok: true, data: { sessionId, protocol: 1, appVersion: 'slow', editorReady: true } };
  const server = createServer(socket => {
    const lines = createInterface({ input: socket });
    lines.once('line', line => {
      const { stream } = JSON.parse(line);
      if (stream) socket.end(JSON.stringify({ id: stream.id, result }) + '\n');
      else setTimeout(() => { if (!socket.destroyed) socket.end(JSON.stringify(result)); }, 800);
    });
  });
  async function probe() {
    const input = new PassThrough(), output = new PassThrough();
    input.end(JSON.stringify({ id: 'info', command: { name: 'session.info' } }) + '\n');
    await runDesktopAutomationCli(['stream'], output, input, start, async () => ({ close() {} }));
    return JSON.parse(output.read().toString());
  }
  let other: Awaited<ReturnType<typeof openWire>> | undefined;
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing TCP port.');
    await writeFile(path.join(dir, 'desktop-automation-' + sessionId + '.json'), JSON.stringify({
      protocol: 1, port: address.port, credential: 'a'.repeat(64),
    }));
    expect(await probe()).toMatchObject({ id: 'info', result });
    other = await openWire(dir, () => { throw new Error('Do not select the fastest editor.'); });
    expect(await probe()).toMatchObject({ ok: false, code: 'SESSION_REQUIRED' });
    expect(start).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    other?.stop();
    server.close();
    await rm(home, { recursive: true, force: true });
  }
}, 10_000);

it('returns bounded parallel reads by ID without overtaking bind or writes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-parallel-'));
  const projectId = randomUUID(), shotId = randomUUID();
  const arrivals: number[] = [];
  const controls = new Map<number, () => void>();
  const waitFor = async (count: number) => {
    const until = Date.now() + 4000;
    while (controls.size < count && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
    expect(controls.size).toBe(count);
  };
  const wire = await openWire(dir, ({ command, sessionId }) => {
    if (command.name === 'query' && command.target.kind === 'shots') {
      const offset = command.target.offset ?? 0;
      arrivals.push(offset);
      return new Promise(resolve => controls.set(offset, () => resolve({ ok: true, data: { offset } })));
    }
    if (command.name === 'query' && command.target.kind === 'project') {
      arrivals.push(100);
      return { ok: true, data: { session: { sessionId, projectId, instanceId: 7 }, revision: 8 } };
    }
    if (command.name === 'shot.rename') {
      expect(command.expectedRevision).toBe(8);
      arrivals.push(101);
      return { ok: true, data: { revision: 9 } };
    }
    throw new Error('Unexpected command');
  });
  const child = spawn(process.execPath, [path.resolve('scripts/panda-live.cjs'), '--session-file', wire.file, 'stream'],
    { stdio: ['pipe', 'pipe', 'ignore'] });
  const reader = createInterface({ input: child.stdout });
  const lines = reader[Symbol.asyncIterator]();
  const send = (frame: object) => child.stdin.write(JSON.stringify(frame) + '\n');
  const next = () => readJsonLine(lines);
  try {
    // An opted-in write is rejected at framing and never reaches Main.
    send({ id: 'invalid', parallelRead: true, command: { name: 'shot.rename', shotId, title: '不可写' } });
    expect(await next()).toMatchObject({ id: 'invalid', result: { ok: false, code: 'CLI_ERROR' } });
    for (let offset = 0; offset < 5; offset++) send({ id: 'read-' + offset, parallelRead: true,
      command: { name: 'query', target: { kind: 'shots', offset, limit: 1 } } });
    send({ id: 'bind', command: { name: 'bind', projectId, instanceId: 7 } });
    send({ id: 'write', useBoundProject: true, command: { name: 'shot.rename', shotId, title: '剪辑' } });
    await waitFor(4);
    expect(arrivals.slice().sort()).toEqual([0, 1, 2, 3]);
    controls.get(2)!();
    expect(await next()).toMatchObject({ id: 'read-2', result: { ok: true, data: { offset: 2 } } });
    await waitFor(5);
    expect(arrivals).not.toContain(100);
    for (const offset of [4, 1, 3, 0]) {
      controls.get(offset)!();
      expect(await next()).toMatchObject({ id: 'read-' + offset, result: { ok: true, data: { offset } } });
    }
    expect(await next()).toMatchObject({ id: 'bind', result: { ok: true } });
    expect(await next()).toMatchObject({ id: 'write', result: { ok: true, data: { revision: 9 } } });
    expect(arrivals.slice(-2)).toEqual([100, 101]);
  } finally {
    child.stdin.end(); child.kill(); reader.close(); wire.stop();
    await rm(dir, { recursive: true, force: true });
  }
}, 12_000);

it('does not clear a healthy project binding when only a parallel read socket drops', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-parallel-drop-'));
  const projectId = randomUUID(), sessionId = randomUUID(), shotId = randomUUID();
  const sockets = new Set<import('node:net').Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    const frames = createInterface({ input: socket });
    frames.on('line', line => {
      const { stream: { id }, command } = JSON.parse(line);
      if (command.name === 'job.status') { socket.destroy(); return; }
      const data = command.name === 'query' ? { session: { sessionId, projectId, instanceId: 2 }, revision: 4 }
        : { session: command.session, revision: command.expectedRevision + 1 };
      socket.write(JSON.stringify({ id, result: { ok: true, data } }) + '\n');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const file = path.join(dir, 'session.json');
  const { port } = server.address() as import('node:net').AddressInfo;
  await writeFile(file, JSON.stringify({ protocol: DESKTOP_AUTOMATION_PROTOCOL, port, credential: 'a'.repeat(64) }));
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, [path.resolve('scripts/panda-live.cjs'), '--session-file', file, 'stream'],
      (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin!.end([
      { id: 'bind', command: { name: 'bind', projectId, instanceId: 2 } },
      { id: 'drop', parallelRead: true, command: { name: 'job.status', jobId: randomUUID() } },
      { id: 'write', useBoundProject: true, command: { name: 'shot.rename', shotId, title: '镜头' } },
    ].map(frame => JSON.stringify(frame)).join('\n') + '\n');
  }).finally(async () => {
    for (const socket of sockets) socket.destroy();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  expect(output.trim().split('\n').map(line => JSON.parse(line))).toMatchObject([
    { id: 'bind', result: { ok: true } },
    { id: 'drop', result: { ok: false, code: 'UNAVAILABLE' } },
    { id: 'write', result: { ok: true, data: { session: { projectId, instanceId: 2 }, revision: 5 } } },
  ]);
}, 8000);

function startClient(file: string) {
  const child = spawn(process.execPath, [path.resolve('scripts/panda-live.cjs'), '--session-file', file, 'stream'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const events: unknown[] = [];
  async function read() {
    const line = await lines.next();
    if (line.done) throw new Error('CLI closed before returning the response.');
    return JSON.parse(line.value);
  }
  return {
    async send(command: object, useBoundProject = false, timings = false) {
      const id = randomUUID();
      child.stdin.write(JSON.stringify({ id, command, useBoundProject, timings }) + '\n');
      for (;;) {
        const response = await read();
        if (response.event) { events.push(response); continue; }
        expect(response.id).toBe(id);
        return response;
      }
    },
    event: async () => events.shift() ?? read(),
    stop: () => child.kill(),
  };
}

it('discovers stream controls before opening a desktop and from the same live stream', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-help-'));
  const cli = path.resolve('scripts/panda-live.cjs');
  const wire = await openWire(dir, () => {
    throw new Error('Local stream discovery must not dispatch to the editor');
  });
  const client = startClient(wire.file);
  try {
    const help = await new Promise<string>((resolve, reject) => {
      execFile(process.execPath, [cli, '--session-dir', path.join(dir, 'not-open'), 'help', 'stream'],
        (error, stdout) => error ? reject(error) : resolve(stdout));
    });
    const offline = JSON.parse(help);
    expect(offline).toMatchObject({ ok: true, data: { name: 'stream', commands: {
      sessions: { name: 'sessions' }, 'inspect-session': { name: 'inspect-session' }, bind: { name: 'bind' },
      watch: { name: 'watch', parameters: expect.stringContaining('Only production-context supports delta and resumeFrom'),
        intervalMs: { default: 500, minimum: 250, maximum: 10000, type: 'integer' },
        timeoutMs: { default: 300000, minimum: 1000, maximum: 1800000, type: 'integer' },
      }, unwatch: { name: 'unwatch' },
    } } });
    expect((await client.send({ name: 'help', command: 'stream' })).result).toEqual(offline);
    expect((await client.send({ name: 'help', command: 'stream', unexpected: true })).result.ok).toBe(false);
    expect((await client.send({ name: 'session.info' })).result).toMatchObject({ ok: true, data: { sessionId: wire.sessionId } });
  } finally {
    client.stop();
    wire.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

it('binds native rehearsal start, derive, compare, confirm, and extract over the real dispatch contract', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-rehearsal-'));
  const root = path.join(dir, 'stream-rehearsal.pandastage');
  const projects = new ProjectService();
  const created = await projects.create(root, { name: '排练工程' });
  const fixture = buildProject();
  const plate = await readFile('tests/fixtures/assets/熊猫 图片.png');
  const assets = await Promise.all(fixture.assets.map(async asset => {
    const relativePath = 'assets/' + asset.relativePath;
    await writeFile(path.join(root, relativePath), plate);
    return { ...asset, relativePath, width: 16, height: 12, sha256: createHash('sha256').update(plate).digest('hex') };
  }));
  const project = { ...fixture, id: created.project.id, assets };
  project.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)!.depth = 0;
  await projects.save(root, project);
  editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
  const instanceId = editorProjectStore.getProjectInstanceId()!;
  const projectId = project.id;
  const before = editorProjectStore.getSnapshot()!;
  const wire = await openWire(dir, request => {
    const result = executeDesktopAutomation(request, () => false);
    // Simulate only the actual EditorShell transport envelope, not the rehearsal outcome.
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false,
      navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    return result;
  });
  const client = startClient(wire.file);
  const send = (action: object) => client.send({ name: 'rehearsal', action }, true);
  try {
    expect((await client.send({ name: 'bind', projectId, instanceId })).result.ok).toBe(true);
    const rename = (title: string) => ({ name: 'shot.rename', shotId: IDS.shot, title });
    const key = { name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerChar,
      edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': -120 } } };
    const { result: started } = await send({ kind: 'start', goal: '选择节奏', shotIds: [IDS.shot],
      variants: [{ label: 'A', operations: [rename('A')] }, { label: 'Motion', operations: [key] }] });
    expect(started).toMatchObject({ ok: true, data: { revision: before.revision } });
    const { setId, candidates: [a, motion] } = started.data;
    const { result: derived } = await send({ kind: 'derive', setId, candidateId: a.id,
      variant: { label: 'B', operations: [rename('B')] } });
    expect(derived).toMatchObject({ ok: true, data: { candidate: { version: 2 } } });
    const candidateId = derived.data.candidate.id;
    expect((await send({ kind: 'compare', setId, candidateIds: [candidateId, motion.id] })).result)
      .toMatchObject({ ok: true, data: { baseRevision: before.revision } });
    expect((await send({ kind: 'confirm', setId, candidateId, expectedRevision: before.revision + 1 })).result)
      .toMatchObject({ ok: false, code: 'CLI_ERROR' });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect((await send({ kind: 'confirm', setId, candidateId })).result)
      .toMatchObject({ ok: true, data: { status: 'confirmed', revision: before.revision + 1,
        retainedDraftId: candidateId, missingImageIds: [] } });
    expect((await send({ kind: 'extract-motion', setId, candidateId: motion.id, shotId: IDS.shot, layerId: IDS.layerChar,
      startMs: 0, endMs: 500, title: '退一步' })).result).toMatchObject({ ok: true, data: { revision: before.revision + 2 } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    expect(editorProjectStore.getSnapshot()?.project.shots[0]?.name).toBe('B');
    const planId = randomUUID();
    expect((await send({ kind: 'start-batch', planId, goal: '试一下普通图片的位移', shotIds: [IDS.shot],
      variants: [{ label: '位移', operations: [{ ...key, layerId: IDS.layerAsset }] }],
    })).result).toMatchObject({ ok: true, data: { setId: planId, revision: before.revision + 2, pending: 1 } });
    const { result: batch } = await send({ kind: 'batch-status', setId: planId });
    expect(batch).toMatchObject({ ok: true, data: { rows: [{ id: expect.any(String), status: 'pending' }] } });
    expect((await send({ kind: 'batch-advance', setId: planId, candidateIds: [batch.data.rows[0].id] })).result)
      .toMatchObject({ ok: true, data: { revision: before.revision + 2, ready: 1, pending: 0 } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    expect((await client.send(rename('C'), true)).result).toMatchObject({ ok: true, data: { revision: before.revision + 3 } });
    expect((await send({ kind: 'batch-status', setId: planId })).result)
      .toMatchObject({ ok: true, data: { revision: before.revision + 2, ready: 1 } });
    expect((await send({ kind: 'start-batch', planId: randomUUID(), goal: '新修订上的试拍', shotIds: [IDS.shot],
      variants: [{ label: '位移', operations: [{ ...key, layerId: IDS.layerAsset }] }],
    })).result).toMatchObject({ ok: true, data: { revision: before.revision + 3, pending: 1 } });
    expect((await send({ kind: 'release', setId: planId })).result.ok).toBe(true);
    const sequenceId = randomUUID();
    const startSequence = (id: string) => send({ kind: 'start-sequence', planId: id, goal: '连续试排',
      shotIds: [IDS.shot], variant: { label: '位移', operations: [{ ...key, layerId: IDS.layerAsset }] } });
    expect((await startSequence(sequenceId)).result)
      .toMatchObject({ ok: true, data: { setId: sequenceId, revision: before.revision + 3 } });
    await vi.waitFor(async () => expect((await send({ kind: 'sequence-status', setId: sequenceId })).result)
      .toMatchObject({ ok: true, data: { status: 'ready', completed: 1, revision: before.revision + 3 } }));
    expect((await client.send(rename('D'), true)).result).toMatchObject({ ok: true, data: { revision: before.revision + 4 } });
    expect((await send({ kind: 'sequence-status', setId: sequenceId })).result)
      .toMatchObject({ ok: true, data: { status: 'ready', revision: before.revision + 3 } });
    const followSequence = randomUUID();
    expect((await startSequence(followSequence)).result)
      .toMatchObject({ ok: true, data: { setId: followSequence, revision: before.revision + 4 } });
    expect((await send({ kind: 'release', setId: sequenceId })).result.ok).toBe(true);
    expect((await send({ kind: 'release', setId: followSequence })).result.ok).toBe(true);
  } finally {
    client.stop();
    wire.stop();
    editorProjectStore.clear();
    await rm(dir, { force: true, recursive: true });
  }
});


it('recalls retained failed sequences across editor reopen, only from the original root, without installing a candidate', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-sequence-recall-'));
  const root = path.join(dir, 'original.pandastage');
  const copyRoot = path.join(dir, 'copy.pandastage');
  const projects = new ProjectService();
  const created = await projects.create(root, { name: '试排留存' });
  const clone = await projects.create(copyRoot, { name: '试排留存' });
  const fixture = new ShotService().duplicate(buildProject(), IDS.shot);
  const sibling = fixture.shots.find(row => row.id !== IDS.shot)!;
  const plate = await readFile('tests/fixtures/assets/熊猫 图片.png');
  const assets = await Promise.all(fixture.assets.map(async asset => {
    const relativePath = 'assets/' + asset.relativePath;
    await Promise.all([root, copyRoot].map(scope => writeFile(path.join(scope, relativePath), plate)));
    return { ...asset, relativePath, width: 16, height: 12, sha256: createHash('sha256').update(plate).digest('hex') };
  }));
  const project = { ...fixture, id: created.project.id, assets };
  expect(clone.project.id).not.toBe(project.id);
  await projects.save(root, project);
  // Open the same valid Project bytes at a different real root. Its own
  // marker need not be rewritten just for this rejection test.
  const openOriginal = async () => editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
  await openOriginal();
  const wire = await openWire(dir, request => {
    const result = executeDesktopAutomation(request, () => false);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false,
      navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    return result;
  });
  let client = startClient(wire.file);
  vi.stubGlobal('window', { pandaStage: { desktopAutomation: { rehearsal: wire.rehearsal } } });
  const approvedProject = await readFile(path.join(root, 'project.json'));
  const send = async (action: object) => (await client.send({ name: 'rehearsal', action }, true)).result;
  const bind = async () => expect((await client.send({ name: 'bind', projectId: project.id,
    instanceId: editorProjectStore.getProjectInstanceId()! })).result.ok).toBe(true);
  try {
    await bind();
    const firstId = randomUUID(), lastId = randomUUID();
    const short = { name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset,
      edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': 1 } } };
    const missing = { ...short, layerId: randomUUID() };
    const steps = Array.from({ length: 48 }, (_, index) => ({ ...short, edit: { ...short.edit,
      values: { 'transform.offsetX': index + 1 } } }));
    const start = (planId: string, operations: unknown[], expectedBaseline?: string) => send({
      kind: 'start-sequence', planId, goal: '连续试排', shotIds: [IDS.shot],
      variant: { label: '位移', operations }, ...(expectedBaseline && { expectedBaseline }),
    });
    const failedAndRetained = (setId: string, completed: number) =>
      vi.waitFor(async () => expect(await send({ kind: 'sequence-status', setId }))
        .toMatchObject({ ok: true, data: { status: 'failed', completed, failure: { step: completed + 1 },
          failureRetention: 'retained' } }));
    expect(await start(firstId, [missing])).toMatchObject({ ok: true });
    await failedAndRetained(firstId, 0);
    expect(await start(lastId, [...steps, missing])).toMatchObject({ ok: true });
    await failedAndRetained(lastId, 48);
    // The user did not have to call retain. A later explicit retry must
    // acknowledge exactly the already-retained receipt, not make a new one.
    expect(await send({ kind: 'sequence-retain', setId: lastId }))
      .toMatchObject({ ok: true, data: { status: 'sequence-retained', reused: true } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(await readFile(path.join(root, 'project.json'))).toEqual(approvedProject);

    client.stop();
    client = startClient(wire.file);
    editorProjectStore.clear();
    editorProjectStore.open(copyRoot, project);
    await bind();
    expect(await send({ kind: 'sequence-recall', setId: firstId })).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    editorProjectStore.clear();
    await openOriginal();
    await bind();
    const listed = await send({ kind: 'sequence-list' });
    expect(listed).toMatchObject({ ok: true, data: { status: 'sequence-list', unreadable: 0, rows: expect.arrayContaining([
      expect.objectContaining({ setId: firstId, completed: 0, continuable: false }),
      expect.objectContaining({ setId: lastId, completed: 48, continuable: true }),
    ]) } });
    expect(await send({ kind: 'sequence-status', setId: lastId })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    const recoveredFirst = await send({ kind: 'sequence-recall', setId: firstId });
    expect(recoveredFirst).toMatchObject({ ok: true,
      data: { status: 'sequence-recalled', sequence: { completed: 0, failure: { step: 1 } } } });
    const recalled = await send({ kind: 'sequence-recall', setId: lastId });
    expect(recalled).toMatchObject({ ok: true, data: { status: 'sequence-recalled', reusablePrefix: 48,
      sequence: { completed: 48, failure: { step: 49 }, plan: { goal: '连续试排' } } } });
    expect(recalled.data.candidate).toBeUndefined();
    expect(recalled.data.sequence.plan.variant.operations).toHaveLength(49);
    expect(recalled.data.sequence.checkpoint).toBeUndefined();
    const { baseline } = recalled.data.sequence;
    const corrected = randomUUID();
    const replacement = { ...short, edit: { ...short.edit, timeMs: 542 } };
    const continueLast = () => send({ kind: 'sequence-continue', planId: corrected, setId: lastId,
      expectedReceiptId: recalled.data.sequence.receiptId, replacement });
    const rejectedPlanId = randomUUID();
    expect(await send({ kind: 'sequence-continue', planId: rejectedPlanId, setId: firstId,
      expectedReceiptId: recoveredFirst.data.sequence.receiptId, replacement })).toMatchObject({ ok: false, code: 'UNAVAILABLE',
        sequenceAdmission: { planId: rejectedPlanId, status: 'not-admitted' } });
    // A different stored tail (even with the exact same saved receipt ID)
    // must not inherit the old checkpoint. The prefix itself is Main-private.
    const savedDraftRoot = path.join(dir, 'rehearsal-drafts');
    const [scopeDirectory] = await readdir(savedDraftRoot);
    const sequencePath = path.join(savedDraftRoot, scopeDirectory!, `sequence-${lastId}.json`);
    const originalRecord = await readFile(sequencePath, 'utf8');
    const changedRecord = JSON.parse(originalRecord);
    expect(changedRecord.checkpoint).toMatchObject({ assets: [{ id: IDS.assetBg }], changes: [expect.any(Object)] });
    changedRecord.plan.variant.operations[48] = short;
    await writeFile(sequencePath, JSON.stringify(changedRecord));
    expect(await continueLast()).toMatchObject({ ok: false, code: 'REVISION_CONFLICT',
      message: expect.stringContaining('原排练步骤内容已变') });
    await writeFile(sequencePath, originalRecord);
    await bind();


    const conflicting = new LayerMotionService().pastePoseSnapshot(editorProjectStore.getSnapshot()!.project,
      { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500 }, { 'transform.offsetX': 777 });
    editorProjectStore.open(root, conflicting);
    await bind();
    const conflictSnapshot = editorProjectStore.getSnapshot();
    expect(await continueLast()).toMatchObject({ ok: true, data: { status: 'sequence-prefix-conflict',
      comparisons: [expect.objectContaining({ current: expect.any(Object), proposed: expect.any(Object) })] } });
    expect(editorProjectStore.getSnapshot()).toBe(conflictSnapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    const handEdited = (await projects.openReadOnly(root)).project;
    await projects.save(root, { ...handEdited, shots: handEdited.shots.map(row => row.id === sibling.id
      ? { ...row, name: '接手人已经手修此镜' } : row) });
    await openOriginal();
    await bind();
    const imagePath = path.join(root, assets.find(row => row.id === IDS.assetBg)!.relativePath);
    await writeFile(imagePath, 'changed original media during takeover');
    expect(await continueLast()).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    await writeFile(imagePath, plate);
    await bind(); // the CLI intentionally invalidates its revision cache after a conflict

    const paste = vi.spyOn(LayerMotionService.prototype, 'pastePoseSnapshot');
    let correctedCandidateId: string;
    try {
      const continued = await continueLast();
      if (!continued.ok) throw new Error(JSON.stringify(continued));
      expect(continued).toMatchObject({ ok: true, data: { status: 'running', completed: 48, reusedPrefix: 48 } });
      correctedCandidateId = await vi.waitFor(async () => {
        const reply = await send({ kind: 'sequence-status', setId: corrected });
        expect(reply).toMatchObject({ ok: true, data: { status: 'ready', reusedPrefix: 48, readOnly: true,
          completed: 49, candidate: { id: expect.any(String) } } });
        if (!reply.ok) throw new Error(reply.message);
        const id = reply.data.candidate.id as string;
        expect(id).not.toBe(corrected);
        return id;
      });
      expect(paste).toHaveBeenCalledTimes(1);
      expect(paste.mock.calls[0]?.[1]).toMatchObject({ timeMs: 542 });
    } finally { paste.mockRestore(); }
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(await send({ kind: 'compare', setId: corrected, candidateIds: [correctedCandidateId] })).toMatchObject({ ok: true });
    const beforeConfirmation = editorProjectStore.getSnapshot();
    await writeFile(imagePath, 'changed original media after ready');
    expect(await send({ kind: 'confirm', setId: corrected, candidateId: correctedCandidateId, acceptPartialMedia: true }))
      .toMatchObject({ ok: false, code: 'UNAVAILABLE', message: expect.stringContaining('只可回看') });
    await writeFile(imagePath, plate);
    expect(await send({ kind: 'confirm', setId: corrected, candidateId: correctedCandidateId }))
      .toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(await send({ kind: 'retain', setId: corrected, candidateId: correctedCandidateId }))
      .toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(editorProjectStore.getSnapshot()).toBe(beforeConfirmation);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(editorProjectStore.getSnapshot()!.project.shots.find(row => row.id === sibling.id)?.name).toBe('接手人已经手修此镜');

    const freshId = randomUUID();
    const prepare = (overrides: object = {}) => send({ kind: 'sequence-prepare-new', planId: freshId, setId: lastId,
      expectedReceiptId: recalled.data.sequence.receiptId, replacement, ...overrides });
    const freshSteps = vi.spyOn(desktopLayerKeys, 'applyDesktopLayerKeyframe');
    try {
      expect(await prepare({ replacement: { ...replacement, shotId: sibling.id } }))
        .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
      expect(await prepare({ expectedReceiptId: randomUUID() })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
      await bind();
      const prepared = await prepare();
      if (!prepared.ok) throw new Error(JSON.stringify(prepared));
      const command = prepared.data.command;
      expect(prepared).toMatchObject({ data: { status: 'sequence-prepared-new', sourceReceiptId: recalled.data.sequence.receiptId,
        replacedStep: 49, startsFromStep: 1, started: false, command: { name: 'rehearsal', session: { projectId: project.id },
          action: { kind: 'start-sequence', planId: freshId, goal: '连续试排', shotIds: [IDS.shot],
            expectedBaseline: expect.stringMatching(/^[0-9a-f]{64}$/u), variant: { operations: [...steps, replacement] } } } } });
      expect(await send({ kind: 'sequence-status', setId: freshId })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
      expect(freshSteps).not.toHaveBeenCalled();
      expect(editorProjectStore.getSnapshot()).toBe(beforeConfirmation);

      const legacy = await prepare({ setId: firstId, planId: randomUUID(), expectedReceiptId: recoveredFirst.data.sequence.receiptId });
      expect(legacy).toMatchObject({ ok: true, data: { replacedStep: 1, started: false,
        command: { action: { variant: { operations: [replacement] } } } } });

      expect((await client.send({ name: 'shot.rename', shotId: sibling.id, title: '等待重排时的新手修' }, true)).result)
        .toMatchObject({ ok: true });
      expect((await client.send(command)).result).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
      const revision = editorProjectStore.getSnapshot()!.revision;
      expect((await client.send({ ...command, action: { ...command.action, expectedRevision: revision } })).result)
        .toMatchObject({ ok: false, code: 'REVISION_CONFLICT', message: expect.stringContaining('工程基准已改变') });
      expect(freshSteps).not.toHaveBeenCalled();
      await bind();
      const refreshed = await prepare();
      if (!refreshed.ok) throw new Error(JSON.stringify(refreshed));
      expect((await client.send(refreshed.data.command)).result).toMatchObject({ ok: true,
        data: { status: 'running', completed: 0, total: 49 } });
      const freshCandidateId = await vi.waitFor(async () => {
        const reply = await send({ kind: 'sequence-status', setId: freshId });
        expect(reply).toMatchObject({ ok: true, data: { status: 'ready', completed: 49, candidate: { id: expect.any(String) } } });
        if (!reply.ok) throw new Error(reply.message);
        const id = reply.data.candidate.id as string;
        expect(id).not.toBe(freshId);
        return id;
      });
      expect(freshSteps).toHaveBeenCalledTimes(49);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      expect(await send({ kind: 'confirm', setId: freshId, candidateId: freshCandidateId }))
        .toMatchObject({ ok: true, data: { status: 'confirmed', changed: true } });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
      expect(editorProjectStore.getSnapshot()!.project.shots.find(row => row.id === sibling.id)?.name).toBe('等待重排时的新手修');
    } finally { freshSteps.mockRestore(); }
    expect(await send({ kind: 'sequence-discard', setId: firstId, expectedReceiptId: randomUUID() }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    await bind();
    expect(await send({ kind: 'sequence-discard', setId: firstId, expectedReceiptId: recoveredFirst.data.sequence.receiptId }))
      .toMatchObject({ ok: true, data: { status: 'sequence-discarded' } });
    expect(await send({ kind: 'sequence-recall', setId: firstId })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await start(randomUUID(), [short], baseline)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  } finally {
    vi.unstubAllGlobals();
    client.stop();
    wire.stop();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 12_000);

it('recovers inside one stream after a desktop restart without replaying an uncertain edit or following another project', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-restart-'));
  const oldProjectId = randomUUID(), newProjectId = randomUUID(), shotId = randomUUID();
  const query = { name: 'query', target: { kind: 'project' } };
  const rename = { name: 'shot.rename', shotId, title: '排练镜头' };
  let oldWrites = 0, newWrites = 0, stopFirst: (() => void) | undefined;
  const first = await openWire(dir, request => {
    if (request.command.name === 'query') return { ok: true, data: {
      session: { sessionId: request.sessionId, projectId: oldProjectId, instanceId: 1 }, revision: 4,
    } };
    oldWrites++;
    stopFirst?.();
    stopFirst = undefined;
    return undefined;
  });
  stopFirst = first.stop;
  const client = startClient(first.file);
  let stopSecond: (() => void) | undefined;
  try {
    expect((await client.send({ name: 'bind', projectId: oldProjectId, instanceId: 1 })).result.ok).toBe(true);
    expect((await client.send(rename, true)).result).toMatchObject({ ok: false, outcomeUnknown: true, wireRequestId: expect.any(String) });
    expect(oldWrites).toBe(1);

    const second = await openWire(dir, request => {
      if (request.command.name === 'query') {
        if (request.command.target.kind !== 'project') return { ok: false, code: 'NOT_FOUND', message: 'Formal read failure' };
        return { ok: true, data: { session: { sessionId: request.sessionId, projectId: newProjectId, instanceId: 1 }, revision: 9 } };
      }
      if (request.command.name !== 'shot.rename') throw new Error('Unexpected command');
      expect(request.command.session.sessionId).toBe(request.sessionId);
      expect(request.command.session.projectId).toBe(newProjectId);
      expect(request.command.expectedRevision).toBe(9);
      newWrites++;
      return { ok: true, data: { revision: 10 } };
    });
    stopSecond = second.stop;
    const failed = await client.send(query);
    expect(failed).toMatchObject({ result: { ok: false, code: 'UNAVAILABLE' },
      recovery: { status: 'bind-required', sessions: [{ sessionId: second.sessionId }] } });
    expect(JSON.stringify(failed)).not.toContain('credential');
    expect(await client.send({ name: 'inspect-session', sessionId: second.sessionId }, false, true))
      .toMatchObject({ result: { ok: true, data: { session: { projectId: newProjectId, instanceId: 1 } } },
        timing: { selectionDiscoveryMs: expect.any(Number), connectMs: expect.any(Number) } });
    expect((await client.send({ name: 'bind', sessionId: second.sessionId, projectId: oldProjectId, instanceId: 1 })).result)
      .toMatchObject({ ok: false, code: 'STALE_SESSION' });
    expect((await client.send(rename, true)).result).toMatchObject({ ok: false, code: 'SESSION_REQUIRED' });
    expect(newWrites).toBe(0);
    expect((await client.send({ name: 'bind', sessionId: second.sessionId, projectId: newProjectId, instanceId: 1 })).result.ok).toBe(true);
    const readFailed = await client.send({ name: 'query', target: { kind: 'shot', shotId } });
    expect(readFailed).toMatchObject({ result: { ok: false, code: 'NOT_FOUND' } });
    expect(readFailed).not.toHaveProperty('recovery');
    expect((await client.send(rename, true)).result).toMatchObject({ ok: true, data: { revision: 10 } });
    expect(oldWrites).toBe(1);
    expect(newWrites).toBe(1);
  } finally {
    client.stop();
    stopFirst?.();
    stopSecond?.();
    await rm(dir, { force: true, recursive: true });
  }
});

it('distinguishes an invalid credential from an uncertain write and verifies discovery before rebinding', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-credential-'));
  const projectId = randomUUID();
  const wire = await openWire(dir, request => ({ ok: true, data: {
    session: { sessionId: request.sessionId, projectId, instanceId: 1 }, revision: 4,
  } }));
  const stale = path.join(dir, 'old-copied-descriptor.json');
  const actual = JSON.parse(await readFile(wire.file, 'utf8'));
  await writeFile(stale, JSON.stringify({ ...actual, credential: '0'.repeat(64) }));
  const client = startClient(stale);
  try {
    expect(await client.send({ name: 'query', target: { kind: 'project' } })).toMatchObject({
      result: { ok: false, code: 'UNAUTHORIZED' }, recovery: { status: 'bind-required', sessions: [{ sessionId: wire.sessionId }] },
    });
    expect((await client.send({ name: 'sessions' })).result).toMatchObject({ ok: true, data: { sessions: [{ sessionId: wire.sessionId }] } });
    const confirmed = await client.send({ name: 'bind', sessionId: wire.sessionId, projectId, instanceId: 1 });
    expect(confirmed.result).toMatchObject({ ok: true, data: { revision: 4 } });
  } finally {
    client.stop();
    wire.stop();
    await rm(dir, { force: true, recursive: true });
  }
});

it('resumes harmless reads on the same live descriptor after an idle connection closes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-idle-'));
  const projectId = randomUUID(), sessionId = randomUUID(), shotId = randomUUID();
  const file = path.join(dir, 'idle-descriptor.json');
  const seen: string[] = [];
  const server = createServer(socket => {
    let request = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      request += chunk;
      let newline = request.indexOf('\n');
      while (newline >= 0) {
        const frame = JSON.parse(request.slice(0, newline));
        request = request.slice(newline + 1);
        newline = request.indexOf('\n');
        seen.push(frame.command.name);
        const result = { ok: true, data: { session: { sessionId, projectId, instanceId: 1 },
          revision: frame.command.name === 'shot.rename' ? 5 : 4 } };
        const reply = JSON.stringify({ id: frame.stream.id, result }) + '\n';
        // Close after the first reads to exercise reconnect. The last read
        // establishes a live connection for the write, not a race against FIN.
        if (seen.length <= 2) { socket.end(reply); return; }
        socket.write(reply);
      }
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The test server did not open a TCP port.');
  await writeFile(file, JSON.stringify({ protocol: 1, port: address.port, credential: 'a'.repeat(64) }));
  const client = startClient(file);
  try {
    expect((await client.send({ name: 'bind', projectId, instanceId: 1 })).result.ok).toBe(true);
    expect((await client.send({ name: 'query', target: { kind: 'project' } })).result.ok).toBe(true);
    expect((await client.send({ name: 'query', target: { kind: 'project' } })).result.ok).toBe(true);
    expect((await client.send({ name: 'shot.rename', shotId, title: 'Take' }, true)).result)
      .toMatchObject({ ok: true, data: { revision: 5 } });
    expect(seen).toEqual(['query', 'query', 'query', 'shot.rename']);
  } finally {
    client.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { force: true, recursive: true });
  }
});

it('retains legacy chunking without a negotiated upload and checks a lost receipt without re-submitting', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-legacy-'));
  const file = path.join(dir, 'session.json');
  const sessionId = randomUUID(), operationId = randomUUID();
  const seen: string[] = [];
  let submittedId: string | undefined;
  const unexpected = new Set<Error>();
  const server = createServer(socket => {
    let closing = false;
    // Windows can reset the peer during intentional disconnect or client
    // shutdown. Readline re-emits input errors independently of the socket.
    const onError = (error: NodeJS.ErrnoException) => {
      if (!closing || error.code !== 'ECONNRESET') unexpected.add(error);
    };
    socket.on('error', onError);
    const lines = createInterface({ input: socket });
    lines.on('error', onError);
    lines.on('line', line => {
      const { stream, command } = JSON.parse(line);
      seen.push(command.name);
      if (command.name === 'production.submit') {
        submittedId = stream.id;
        closing = true;
        socket.destroy();
        return;
      }
      const data = command.name === 'session.info' ? { sessionId, stream: true,
        ...(submittedId && command.wireRequestId === submittedId && {
          wireReceipt: { state: 'replied', command: 'production.submit', ok: true },
        }) } : { status: 'uploading' };
      const reply = JSON.stringify({ id: stream.id, result: { ok: true, data } }) + '\n';
      if (command.name === 'session.info' && submittedId) {
        closing = true;
        socket.end(reply);
      } else socket.write(reply);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as import('node:net').AddressInfo;
  await writeFile(file, JSON.stringify({ protocol: DESKTOP_AUTOMATION_PROTOCOL, port, credential: 'a'.repeat(64) }));
  const client = startClient(file);
  try {
    const lost = await client.send({ name: 'production.submit', operationId, session: { sessionId, projectId: randomUUID(), instanceId: 1 },
      expectedRevision: 0, script: '文'.repeat(23000) });
    expect(lost.result).toMatchObject({ outcomeUnknown: true, operationId, wireRequestId: submittedId,
      wireReceipt: { state: 'replied', command: 'production.submit', ok: true } });
    expect(seen).toEqual(['session.info', 'production.stage', 'production.stage', 'production.stage', 'production.submit', 'session.info']);
  } finally {
    client.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { force: true, recursive: true });
  }
  expect([...unexpected]).toEqual([]);
});

it('recovers a lost job read once and retains the original identities on an interrupted write', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-interrupted-'));
  const file = path.join(dir, 'descriptor.json');
  const seen: string[] = [];
  const jobId = randomUUID(), operationId = randomUUID(), generation = randomUUID();
  const server = createServer(socket => {
    let input = '';
    socket.setEncoding('utf8');
    socket.on('error', () => undefined);
    socket.on('data', chunk => {
      input += chunk;
      if (!input.endsWith('\n')) return;
      const { stream, command } = JSON.parse(input);
      input = '';
      seen.push(command.name);
      if (seen.length !== 2) { socket.destroy(); return; }
      socket.write(JSON.stringify({ id: stream.id, result: { ok: true, data: { jobId, status: 'running' } } }) + '\n');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing test port');
  await writeFile(file, JSON.stringify({ protocol: 1, port: address.port, credential: 'a'.repeat(64) }));
  const client = startClient(file);
  try {
    expect(await client.send({ name: 'job.status', jobId }, false, true)).toMatchObject({
      result: { ok: true, data: { jobId, status: 'running' } },
      timing: { command: 'job.status', retry: { wireRequestId: expect.any(String) } },
    });
    const lost = await client.send({ name: 'export.prepare', jobId, outputPath: 'private-file' }, false, true);
    expect(lost).toMatchObject({ result: { ok: false, outcomeUnknown: true, jobId, wireRequestId: expect.any(String) },
      timing: { command: 'export.prepare', elapsedMs: expect.any(Number), transport: 'disconnected' } });
    expect(JSON.stringify(lost)).not.toContain('private-file');
    expect((await client.send({ name: 'production.submit', operationId, generation })).result)
      .toMatchObject({ outcomeUnknown: true, operationId, generation });
    expect(seen).toEqual(['job.status', 'job.status', 'export.prepare', 'production.submit']);
    await new Promise<void>(resolve => server.close(() => resolve()));
    const offline = await client.send({ name: 'export.start', jobId }, false, true);
    expect(offline.result).toMatchObject({ ok: false, code: 'UNAVAILABLE', message: expect.stringContaining('not sent') });
    expect(offline.result).not.toHaveProperty('outcomeUnknown');
  } finally {
    client.stop();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { force: true, recursive: true });
  }
});

it('does not present a mismatched wire receipt as the current stream result', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-wrong-id-'));
  const file = path.join(dir, 'descriptor.json');
  const fakeSession = randomUUID();
  const requests: Array<{ name: string; id: string }> = [];
  const server = createServer(socket => {
    let input = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      input += chunk;
      if (!input.endsWith('\n')) return;
      const frame = JSON.parse(input);
      if (!frame.stream) { socket.end(JSON.stringify({ ok: false }) + '\n'); return; }
      requests.push({ name: frame.command.name, id: frame.stream.id });
      socket.end(JSON.stringify({ id: 'unrelated', result: { ok: true, data: { sessionId: fakeSession } } }) + '\n');
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server did not open a TCP port.');
  await writeFile(file, JSON.stringify({ protocol: 1, port: address.port, credential: 'a'.repeat(64) }));
  const client = startClient(file);
  try {
    const { result } = await client.send({ name: 'session.info' });
    expect(result).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(result).not.toHaveProperty('data');
    expect(requests.map(request => request.name)).toEqual(['session.info', 'session.info']);
    expect(new Set(requests.map(request => request.id)).size).toBe(2);
  } finally {
    client.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { force: true, recursive: true });
  }
});

it('delivers the authorized observation as soon as its files settle, even across watch registration', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-observe-notify-'));
  const jobId = randomUUID();
  let finish!: () => void;
  const complete = new Promise<void>(resolve => { finish = resolve; });
  const jobs = createDesktopFrameObservationJobs({
    getActiveJobId: () => null, getJob: () => null, cancelJob: () => false, startPngSequenceExport: () => { throw Error('No replay'); },
  }, () => null, dir);
  let ready = false;
  const wire = await openWire(dir, () => { throw Error('No editor dispatch'); }, undefined, undefined, undefined, undefined, undefined, {
    ...jobs, has: id => id === jobId, whenSettled: id => id === jobId ? complete : undefined,
    inspectAuthorized: async () => ({ ok: true, data: { kind: 'frame-observation', jobId,
      status: ready ? 'completed' : 'running', ...(ready && { frames: [{ path: 'verified.png' }] }) } }),
  });
  const client = startClient(wire.file);
  const watch = () => client.send({ name: 'watch', status: { name: 'job.status', jobId }, intervalMs: 10_000, timeoutMs: 1_500 });
  try {
    const { id } = await watch();
    expect(await client.event()).toMatchObject({ id, state: 'progress', sequence: 1 });
    ready = true;
    finish();
    expect(await client.event()).toMatchObject({ id, state: 'settled', sequence: 2,
      result: { data: { status: 'completed', frames: [{ path: 'verified.png' }] } } });
    const again = await watch();
    expect(await client.event()).toMatchObject({ id: again.id, state: 'settled', sequence: 1 });
  } finally {
    finish();
    client.stop();
    wire.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

it('watches a paused queue job through rendering and publication without starting a second export', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-queue-watch-'));
  const jobId = randomUUID();
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const lookup = vi.fn().mockResolvedValueOnce({ jobId, state: 'paused' })
    .mockResolvedValueOnce({ jobId, state: 'queued' })
    .mockResolvedValueOnce({ jobId, state: 'running', phase: 'rendering', completedFrames: 3, totalFrames: 5 })
    .mockResolvedValue({ jobId, state: 'completed', outputPath: 'finished.mp4' });
  const worker = { lookup, command: vi.fn(), submit: vi.fn(), submitMany: vi.fn(), derive: vi.fn() };
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir,
    cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '1.2.3', getWindow: () => null,
    exportQueue: { worker, snapshot: () => null } });
  const client = startClient(path.join(dir, (await readdir(dir))[0]!));
  try {
    const { id } = await client.send({ name: 'watch', status: { name: 'job.status', jobId }, intervalMs: 250, timeoutMs: 5000 });
    for (const phase of ['paused', 'queued', 'rendering']) {
      expect(await client.event()).toMatchObject({ id, state: 'progress', result: { data: { jobType: 'queue', phase } } });
    }
    expect(await client.event()).toMatchObject({ id, state: 'settled', result: { data: { status: 'completed', outputPath: 'finished.mp4' } } });
    expect(worker.command).not.toHaveBeenCalled();
    expect(worker.submit).not.toHaveBeenCalled();
  } finally {
    client.stop();
    close();
    await rm(dir, { force: true, recursive: true });
  }
});

it('sends correlated changes from formal receipt reads without blocking foreground commands or replaying any write', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-watch-'));
  const jobId = randomUUID(), failedId = randomUUID(), ongoingId = randomUUID(), projectId = randomUUID();
  let polls = 0;
  const formalRequest = vi.fn(() => { throw new Error('The watcher must not start a job.'); });
  const inspect: NonNullable<Parameters<typeof startDesktopAutomation>[0]['exportJobs']>['inspect'] = command => {
    if (command.name !== 'job.status') throw new Error('The watcher must not mutate a job.');
    if (command.jobId === failedId) return { ok: true, data: { jobId: failedId, status: 'failed', error: 'Native test job failed' } };
    if (command.jobId === ongoingId) return { ok: true, data: { jobId: ongoingId, status: 'running', phase: 'rendering' } };
    if (++polls < 3) return { ok: true, data: { jobId, status: 'running', completedFrames: 4, totalFrames: 8 } };
    return { ok: true, data: { jobId, status: 'completed', completedFrames: 8, totalFrames: 8 } };
  };
  const wire = await openWire(dir, () => { throw new Error('The watcher must only query Main.'); }, {
    request: formalRequest, inspect, cache: async () => { throw new Error('Unexpected cache request'); },
    has: id => id === jobId || id === failedId || id === ongoingId, whenCopySettled: () => undefined,
    whenPrepared: () => undefined, whenExportSettled: async () => {},
  });
  const client = startClient(wire.file);
  const watch = (id: string) => client.send({ name: 'watch', status: { name: 'job.status', jobId: id }, intervalMs: 250, timeoutMs: 1_000 });
  try {
    expect((await client.send({ name: 'watch', status: { name: 'job.cancel', jobId } })).result)
      .toMatchObject({ ok: false, code: 'CLI_ERROR' });
    const { id, result } = await watch(jobId);
    expect(result).toMatchObject({ data: { watching: id, kind: 'receipt', sequence: 0 } });
    expect(await client.event()).toMatchObject({ id, event: 'receipt', state: 'progress', sequence: 1,
      result: { ok: true, data: { status: 'running', completedFrames: 4, totalFrames: 8 } } });
    const identity = await client.send({ name: 'session.info' });
    expect(identity.id).not.toBe(id);
    expect(identity.result).toMatchObject({ ok: true, data: { sessionId: wire.sessionId } });
    expect(await client.event()).toMatchObject({ id, event: 'receipt', state: 'settled', sequence: 2,
      result: { ok: true, data: { status: 'completed', completedFrames: 8 } } });
    expect(polls).toBe(3);
    expect((await client.send({ name: 'unwatch', watchId: id })).result.data).toEqual({ released: false });

    const failed = await watch(failedId);
    expect(await client.event()).toMatchObject({ id: failed.id, state: 'settled',
      result: { data: { status: 'failed', error: 'Native test job failed' } } });
    const missing = await client.send({ name: 'watch', status: { name: 'production.status', operationId: randomUUID(),
      session: { sessionId: wire.sessionId, projectId, instanceId: 1 } } });
    expect(await client.event()).toMatchObject({ id: missing.id, state: 'unavailable', result: { ok: false, code: 'NOT_FOUND' } });
    const active = await watch(ongoingId);
    expect(await client.event()).toMatchObject({ id: active.id, state: 'progress' });
    expect((await client.send({ name: 'unwatch', watchId: active.id })).result.data).toEqual({ released: true });
    const expired = await watch(ongoingId);
    expect(await client.event()).toMatchObject({ id: expired.id, state: 'progress', sequence: 1 });
    expect(await client.event()).toMatchObject({ id: expired.id, state: 'expired', sequence: 2, result: { ok: false, code: 'TIMEOUT' } });
    expect(formalRequest).not.toHaveBeenCalled();
  } finally {
    client.stop();
    wire.stop();
    await rm(dir, { force: true, recursive: true });
  }
});

it('reports a settled formal production receipt issued once by Main without re-submitting the script', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-production-watch-'));
  const projectId = randomUUID(), operationId = randomUUID();
  let submissions = 0, finish: ((result: DesktopAutomationResult) => void) | undefined;
  const wire = await openWire(dir, request => {
    if (request.command.name !== 'script.apply') throw new Error('Unexpected editor request while observing production.');
    submissions++;
    return new Promise(resolve => { finish = resolve; });
  });
  const client = startClient(wire.file);
  try {
    const session = { sessionId: wire.sessionId, projectId, instanceId: 1 };
    expect((await client.send({ name: 'production.submit', operationId, session, expectedRevision: 4,
      script: '镜头：观察回执' })).result).toMatchObject({ ok: true, data: { status: 'running', operationId } });
    const { id } = await client.send({ name: 'watch', status: { name: 'production.status', operationId, session }, intervalMs: 250 });
    expect(await client.event()).toMatchObject({ id, state: 'progress', result: { data: { status: 'running', operationId } } });
    finish?.({ ok: true, data: { revision: 5, editorSynced: true } });
    expect(await client.event()).toMatchObject({ id, state: 'settled',
      result: { data: { status: 'completed', operationId, result: { data: { revision: 5, editorSynced: true } } } } });
    expect(submissions).toBe(1);
  } finally {
    client.stop();
    wire.stop();
    await rm(dir, { force: true, recursive: true });
  }
});

it('reads stills in Main, rejects replacement and oversized replies, and keeps the stream usable', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-image-'));
  const project = buildProject();
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  project.assets[0]!.sha256 = sha256;
  let revision = 5, replace = false, large = false, stale = false;
  const wire = await openWire(dir, ({ command, sessionId }) => {
    if (command.name === 'asset.image.read') return { ok: true, data: { fallback: true } };
    expect(command.name).toBe('query');
    return { ok: true, data: { session: { sessionId, projectId: project.id, instanceId: 2 }, revision, project: { root: dir },
      desktopAvailability: { hasProject: true, dirty: false, paused: false, busy: false,
        navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true } } };
  }, undefined, undefined, () => ({ project, revision: stale ? 0 : revision, dirty: false, openInstanceId: 2 }),
  undefined, undefined, undefined, { readStill: async (_, request) => {
    expect(request).toEqual({ projectRoot: dir, assetId: IDS.assetBg, sha256 });
    revision++; // An unrelated edit does not change the source.
    if (replace) project.assets[0]!.sha256 = 'c'.repeat(64);
    return { ok: true, assetId: IDS.assetBg, status: 'ready', width: 1920, height: 1080, mimeType: 'image/png',
      byteLength: large ? 48 * 1024 * 1024 : bytes.length, bytes };
  } });
  const client = startClient(wire.file);
  const command = { name: 'asset.image.read', session: { sessionId: wire.sessionId, projectId: project.id, instanceId: 2 },
    assetId: IDS.assetBg };
  try {
    expect((await client.send(command)).result).toEqual({ ok: true, data: { assetId: IDS.assetBg, width: 1920, height: 1080,
      mimeType: 'image/png', bytesBase64: 'AQIDBA==', byteLength: 4 } });
    replace = true;
    expect((await client.send(command)).result).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    replace = false;
    project.assets[0]!.sha256 = sha256;
    large = true;
    expect((await client.send(command)).result).toMatchObject({ ok: false, message: expect.stringContaining('--image-dir') });
    stale = true;
    expect((await client.send(command)).result).toMatchObject({ ok: true, data: { fallback: true } });
    expect((await client.send({ name: 'session.info' })).result.ok).toBe(true);
  } finally {
    client.stop(); wire.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

it('ACKs only an actually captured projection, reports versioned updates and stops on an instance switch', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-projection-'));
  const project = buildProject();
  editorProjectStore.open(path.join(dir, 'first.pandastage'), project);
  const wire = await openWire(dir, request => executeDesktopAutomation(request, () => false),
    undefined, undefined, undefined, undefined, undefined, undefined, { projectChangeEvents: true });
  const off = editorProjectStore.subscribeChanges(wire.changed);
  const client = startClient(wire.file);
  try {
    const session = { sessionId: wire.sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const revision = editorProjectStore.getSnapshot()!.revision;
    const query = { name: 'query', target: { kind: 'production-context', sections: { shots: { limit: 1 }, characters: { limit: 1 } } } };
    const pinned = { ...query, snapshot: { ...session, revision } };
    expect((await client.send({ ...pinned, snapshot: { ...session, sessionId: randomUUID(), revision } })).result)
      .toMatchObject({ ok: false, code: 'STALE_SESSION' });
    const mismatch = await client.send({ name: 'watch', projection: { ...pinned, snapshot: { ...session, revision: revision + 1 } },
      intervalMs: 250, timeoutMs: 1500 });
    expect(mismatch.result).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect((await client.send({ name: 'unwatch', watchId: mismatch.id })).result.data).toEqual({ released: false });
    expect((await client.send({ name: 'bind', projectId: session.projectId, instanceId: session.instanceId })).result.ok).toBe(true);
    expect((await client.send(query, true)).result).toMatchObject({ ok: true, data: { session, revision,
      sections: { shots: { items: [expect.objectContaining({ id: IDS.shot })] }, characters: { items: expect.any(Array) } },
    } });
    const subscription = await client.send({ name: 'watch', projection: query, intervalMs: 10000, timeoutMs: 3000 }, true);
    expect(subscription).toMatchObject({ result: { ok: true, data: { kind: 'projection',
      initial: { session, revision, contextMode: 'snapshot', sections: { shots: { items: expect.any(Array) } } } } } });

    editorProjectStore.editProject(value => ({ ...value, shots: value.shots.map(shot =>
      shot.id === IDS.shot ? { ...shot, name: '修订后的镜头' } : shot) }), 'author change');
    expect(await client.event()).toMatchObject({ id: subscription.id, event: 'projection', state: 'updated', result: {
      ok: true, data: { session, revision: revision + 1, sections: { shots: { items: [expect.objectContaining({ name: '修订后的镜头' })] } } },
    } });
    expect((await client.send(pinned)).result).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });

    editorProjectStore.open(path.join(dir, 'second.pandastage'), project);
    expect(await client.event()).toMatchObject({ id: subscription.id, event: 'projection', state: 'unavailable',
      result: { ok: false, code: 'STALE_SESSION' } });
    expect((await client.send({ name: 'unwatch', watchId: subscription.id })).result.data).toEqual({ released: false });
  } finally {
    off();
    client.stop();
    wire.stop();
    await rm(dir, { force: true, recursive: true });
  }
}, 10_000);

it('watches verified shot and object snapshots without replaying unrelated revisions', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-scoped-watch-'));
  const project = buildProject();
  editorProjectStore.open(path.join(dir, 'episode.pandastage'), project);
  const wire = await openWire(dir, request => executeDesktopAutomation(request, () => false));
  const client = startClient(wire.file);
  let reconnected: ReturnType<typeof startClient> | undefined;
  try {
    const identity = { sessionId: wire.sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const revision = editorProjectStore.getSnapshot()!.revision;
    const shot = { name: 'watch', projection: { name: 'query', snapshot: identity, target: { kind: 'shot', shotId: IDS.shot } },
      intervalMs: 250, timeoutMs: 4000 };
    const object = { ...shot, projection: { ...shot.projection, target: { kind: 'object', shotId: IDS.shot, layerId: IDS.layerAsset } } };
    const help = (await client.send({ name: 'help', command: 'stream' })).result.data.commands.watch;
    expect(help.intervalMs).toEqual({ default: 500, minimum: 250, maximum: 10000, type: 'integer' });
    expect(help.timeoutMs).toEqual({ default: 300000, minimum: 1000, maximum: 1800000, type: 'integer' });
    for (const bounds of [{}, { intervalMs: 250, timeoutMs: 1000 }, { intervalMs: 10000, timeoutMs: 1800000 }]) {
      const accepted = await client.send({ name: 'watch', projection: object.projection, ...bounds });
      expect(accepted.result).toMatchObject({ ok: true, data: { initial: { object: { id: IDS.layerAsset } } } });
      expect((await client.send({ name: 'unwatch', watchId: accepted.id })).result).toMatchObject({ ok: true, data: { released: true } });
    }
    for (const invalid of [{ intervalMs: 249 }, { intervalMs: 10001 }, { intervalMs: 250.5 },
      { timeoutMs: 999 }, { timeoutMs: 1800001 }, { timeoutMs: '1000' }]) {
      expect((await client.send({ ...object, ...invalid })).result).toMatchObject({ ok: false, message: expect.stringContaining('intervalMs 250–10000') });
    }
    expect((await client.send({ ...object, status: { name: 'job.status', jobId: randomUUID() } })).result.ok).toBe(false);
    expect((await client.send({ ...object, delivery: 'delta' })).result.ok).toBe(false);
    expect((await client.send({ ...object, delivery: 'delta', resumeFrom: { contextToken: randomUUID(), revision } })).result.ok).toBe(false);
    const watchShot = await client.send(shot), watchObject = await client.send(object);
    expect(watchShot.result).toMatchObject({ ok: true, data: { sequence: 0, initial: { revision, shot: { id: IDS.shot } } } });
    expect(watchObject.result).toMatchObject({ ok: true, data: { sequence: 0, initial: { revision, object: { id: IDS.layerAsset } } } });
    editorProjectStore.editProject(before => ({ ...before, shots: before.shots.map(row => row.id === IDS.shot
      ? { ...row, name: '新镜头' } : row) }), 'rename Shot');
    expect(await client.event()).toMatchObject({ id: watchShot.id, event: 'projection', sequence: 1, state: 'updated',
      result: { data: { revision: revision + 1, shot: { name: '新镜头' } } } });
    editorProjectStore.editProject(before => ({ ...before, shots: before.shots.map(row => row.id === IDS.shot
      ? { ...row, layers: row.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, name: '新对象名' } : layer) } : row) }), 'rename object');
    // If an unchanged-object emission had been queued on shot rename, this is not the expected revision/value.
    expect(await client.event()).toMatchObject({ id: watchObject.id, event: 'projection', sequence: 1, state: 'updated',
      result: { data: { revision: revision + 2, object: { name: '新对象名' } } } });
    client.stop();
    reconnected = startClient(wire.file);
    expect((await reconnected.send(object)).result).toMatchObject({ ok: true, data: { sequence: 0,
      initial: { revision: revision + 2, object: { id: IDS.layerAsset, name: '新对象名' } } } });
    editorProjectStore.open(path.join(dir, 'another.pandastage'), project);
    expect(await reconnected.event()).toMatchObject({ event: 'projection', sequence: 1, state: 'unavailable',
      result: { ok: false, code: 'STALE_SESSION' } });
  } finally {
    reconnected?.stop(); client.stop(); wire.stop(); editorProjectStore.clear();
    await rm(dir, { force: true, recursive: true });
  }
}, 10_000);

it('streams opt-in scoped projection deltas and safely reseeds when the base was evicted', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-delta-'));
  const project = buildProject();
  editorProjectStore.open(path.join(dir, 'episode.pandastage'), project);
  const wire = await openWire(dir, request => executeDesktopAutomation(request, () => false));
  const client = startClient(wire.file);
  try {
    const identity = { sessionId: wire.sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const revision = editorProjectStore.getSnapshot()!.revision;
    const projection = { name: 'query', snapshot: { ...identity, revision },
      target: { kind: 'production-context', sections: { shots: { limit: 1 }, characters: { limit: 1 } } } };
    const { id, result } = await client.send({ name: 'watch', projection, delivery: 'delta', intervalMs: 500, timeoutMs: 4000 });
    expect(result).toMatchObject({ ok: true, data: { initial: { revision, contextMode: 'snapshot', contextToken: expect.any(String),
      sections: { shots: expect.any(Object), characters: expect.any(Object) } } } });
    const base = result.data.initial.contextToken;
    // An unchanged read neither advances the chain nor evicts its own live base.
    expect((await client.send({ ...projection, target: { ...projection.target, incremental: { since: base } } })).result.data)
      .toMatchObject({ contextMode: 'delta', contextToken: base, baseContextToken: base, baseRevision: revision, sections: {} });
    const rename = (name: string) => editorProjectStore.editProject(value => ({ ...value,
      shots: value.shots.map(shot => shot.id === IDS.shot ? { ...shot, name } : shot),
    }), 'Rename');
    rename('Delta 1');
    const update = await client.event() as { result: { data: { sections: Record<string, unknown> } } };
    expect(update).toMatchObject({ id, event: 'projection', state: 'updated', result: { data: {
      revision: revision + 1, contextMode: 'delta', contextToken: expect.any(String), baseContextToken: base, baseRevision: revision,
      sections: { shots: { items: [expect.objectContaining({ name: 'Delta 1' })] } },
    } } });
    expect(Object.keys(update.result.data.sections)).toEqual(['shots']);

    for (let offset = 0; offset < 8; offset++) {
      expect((await client.send({ name: 'query', snapshot: identity, target: { kind: 'production-context',
        sections: { shots: { offset, limit: 2 } }, incremental: {} } })).result.ok).toBe(true);
    }
    rename('After eviction');
    const reset = await client.event() as { result: { data: { contextToken: string } } };
    expect(reset).toMatchObject({ id, event: 'projection', state: 'updated', result: { data: {
      revision: revision + 2, contextMode: 'snapshot', contextToken: expect.any(String),
      sections: { shots: { items: [expect.objectContaining({ name: 'After eviction' })] }, characters: expect.any(Object) },
    } } });
    rename('Delta 2');
    expect(await client.event()).toMatchObject({ id, state: 'updated', result: { data: {
      revision: revision + 3, contextMode: 'delta', baseContextToken: reset.result.data.contextToken,
    } } });
  } finally {
    client.stop();
    wire.stop();
    editorProjectStore.clear();
    await rm(dir, { force: true, recursive: true });
  }
});

it('resumes a watched projection from its verified base after starting a fresh CLI', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-watch-resume-'));
  const project = buildProject();
  editorProjectStore.open(path.join(dir, 'rehearsal.pandastage'), project);
  const wire = await openWire(dir, request => executeDesktopAutomation(request, () => false));
  const first = startClient(wire.file);
  let second: ReturnType<typeof startClient> | undefined;
  try {
    const identity = { sessionId: wire.sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const projection = { name: 'query', snapshot: identity,
      target: { kind: 'production-context', sections: { shots: { limit: 1 }, characters: { limit: 1 } } } };
    const watch = { name: 'watch', projection, delivery: 'delta', intervalMs: 250 };
    const prior = await first.send(watch);
    expect(prior.result).toMatchObject({ ok: true, data: { initial: { contextMode: 'snapshot', contextToken: expect.any(String) } } });
    const { contextToken, revision } = prior.result.data.initial;
    first.stop();
    editorProjectStore.editProject(value => ({ ...value, shots: value.shots.map(shot =>
      shot.id === IDS.shot ? { ...shot, name: '第一次断线间修改' } : shot),
    }), 'Director change');

    second = startClient(wire.file);
    const resume = { contextToken, revision };
    const next = await second.send({ ...watch, resumeFrom: resume });
    expect(next.result).toMatchObject({ ok: true, data: { initial: { session: identity, revision: revision + 1,
      contextMode: 'delta', baseContextToken: contextToken, baseRevision: revision,
      sections: { shots: { items: [expect.objectContaining({ name: '第一次断线间修改' })] } },
    } } });
    expect(Object.keys(next.result.data.initial.sections)).toEqual(['shots']);
    expect((await second.send({ ...watch, resumeFrom: { ...resume, revision: revision + 1 } })).result)
      .toMatchObject({ ok: false, code: 'STALE_SESSION' });
    const unknown = await second.send({ ...watch, resumeFrom: { ...resume, contextToken: randomUUID() } });
    expect(unknown.result).toMatchObject({ ok: true, data: { initial: { contextMode: 'snapshot',
      sections: { shots: expect.any(Object), characters: expect.any(Object) },
    } } });
    const otherPage = { ...projection, target: { ...projection.target, sections: { characters: { limit: 1 } } } };
    expect((await second.send({ ...watch, projection: otherPage, resumeFrom: resume })).result)
      .toMatchObject({ ok: true, data: { initial: { contextMode: 'snapshot', sections: { characters: expect.any(Object) } } } });
    expect((await second.send({ ...watch, delivery: undefined, resumeFrom: resume })).result)
      .toMatchObject({ ok: false, code: 'CLI_ERROR' });
  } finally {
    first.stop();
    second?.stop();
    wire.stop();
    await rm(dir, { recursive: true, force: true });
  }
});


it.each([
  { label: 'reuses mixed native key steps after saved takeover, recomputes affected scope and adopts once', scenario: 'keys' },
  { label: 'isolates a corrupt retained graph image and resumes independent steps after repair', scenario: 'damaged-image' },
  { label: 'reuses native placed prop output by exact ID after media repair and protects unrelated native work', scenario: 'prop' },
  { label: 'resumes and verifies a prop beside a 16-image performer in one edit', scenario: 'prop-with-rig' },
])('$label', async ({ scenario }) => {
  const withRig = scenario === 'prop-with-rig';
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-mixed-sequence-'));
  const root = path.join(dir, 'original.pandastage');
  const projects = new ProjectService();
  const created = await projects.create(root, { name: '混合续排' });
  const fixture = buildBoneFixture();
  const boneId = randomUUID();
  const rigged = withBones(fixture.project, fixture.characterId, [{ id: boneId, parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 } }]);
  if (withRig) {
    // One legal 16-image performer plus a separate prop exceeds a single step's limit.
    const actor = rigged.characters.find(row => row.id === fixture.characterId);
    if (actor?.mode !== 'adaptive-parts') throw Error('fixture performer');
    const part = actor.parts[0]!, image = rigged.assets.find(row => row.id === part.assetId)!;
    actor.parts = Array.from({ length: 16 }, (_, drawOrder) => {
      const assetId = randomUUID();
      rigged.assets.push({ ...image, id: assetId, relativePath: 'part-' + drawOrder + '.png' });
      return { ...part, assetId, partId: randomUUID(), drawOrder, source: { kind: 'manual', sourceId: 'piece-' + drawOrder } };
    });
  }
  const assets = await Promise.all(rigged.assets.map(async asset => {
    const relativePath = 'assets/' + asset.relativePath;
    if (asset.kind !== 'image') throw Error('fixture media');
    const plate = encodeRgbaPng({ width: asset.width, height: asset.height, data: new Uint8Array(asset.width * asset.height * 4).fill(255) });
    await writeFile(path.join(root, relativePath), plate);
    return { ...asset, relativePath, sha256: createHash('sha256').update(plate).digest('hex') };
  }));
  const project = ProjectSchema.parse({ ...rigged, id: created.project.id, assets,
    characters: rigged.characters.map(actor => actor.id === IDS.character ? {
      ...actor, mode: 'composite', bodyAssetId: IDS.assetChar2, bodyPlacement: { offsetX: 0, offsetY: 50, scale: 1 },
      facePlacement: { offsetX: 10, offsetY: -10, scale: 1, rotationDeg: 0, flipX: false },
    } : actor) });
  await projects.save(root, project);
  const reopen = async () => { editorProjectStore.clear(); editorProjectStore.open(root, (await projects.openReadOnly(root)).project); };
  await reopen();
  const wire = await openWire(dir, request => {
    const result = executeDesktopAutomation(request, () => false);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    return result;
  });
  const client = startClient(wire.file);
  vi.stubGlobal('window', { pandaStage: { desktopAutomation: { rehearsal: wire.rehearsal } } });
  const send = async (action: object) => (await client.send({ name: 'rehearsal', action }, true)).result;
  const bind = async () => expect((await client.send({ name: 'bind', projectId: project.id,
    instanceId: editorProjectStore.getProjectInstanceId()! })).result.ok).toBe(true);
  const readStatus = (setId: string, status: string) => vi.waitFor(async () => {
    const reply = await send({ kind: 'sequence-status', setId });
    expect(reply).toMatchObject({ ok: true, data: { status } });
    if (!reply.ok) throw Error(reply.message);
    return reply.data;
  }, { timeout: 6000 });
  try {
    await bind();
    const planId = randomUUID();
    const rootKey = { name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset,
      edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': 1 } } };
    const bone = { name: 'character.bone.keyframe', shotId: IDS.shot, layerId: fixture.layerId, boneId,
      edit: { kind: 'upsert', timeMs: 500, values: { 'transform.rotationDeg': 20 } } };
    const face = { name: 'character.face.keyframe', shotId: IDS.shot, layerId: IDS.layerChar,
      edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': 15 } } };
    if (scenario === 'prop' || withRig) {
      const assetId = randomUUID(), propId = randomUUID(), producer = randomUUID(), consumer = randomUUID(), independent = randomUUID();
      const media = encodeRgbaPng({ width: 4, height: 4, data: new Uint8Array(64).fill(255) });
      const sha256 = createHash('sha256').update(media).digest('hex');
      const relativePath = 'assets/prop-sequence.png';
      const base = ProjectSchema.parse({ ...project, assets: [...project.assets, {
        id: assetId, kind: 'image', name: '道具', usage: 'prop', keywords: [], relativePath, sha256,
        width: 4, height: 4, mimeType: 'image/png',
      }] });
      await projects.save(root, base); await reopen(); await bind();
      const steps = [{ id: producer, dependsOn: [], outputProperty: 'propLayerId' },
        { id: consumer, dependsOn: [producer], input: { producerStepId: producer, property: 'propLayerId' } },
        { id: independent, dependsOn: [] }];
      const place = { name: 'layer.place', shotId: IDS.shot, layerId: propId,
        source: { kind: 'image', assetId }, sourceSha256: sha256, position: { x: 320, y: 420 } };
      const key = { ...rootKey, layerId: propId, edit: { ...rootKey.edit, values: { 'transform.offsetX': 60 } } };
      const startGraph = (planId: string, operations: object[]) => send({ kind: 'start-sequence',
        planId, goal: '补道具文件后续排', shotIds: [IDS.shot], steps, variant: { label: '新道具原生键', operations } });
      const first = randomUUID();
      expect(await startGraph(first, [place, key, withRig ? bone : face])).toMatchObject({ ok: true });
      expect(await readStatus(first, 'failed')).toMatchObject({ completed: 1, failureRetention: 'retained', steps: [
        { id: producer, status: 'failed' }, { id: consumer, status: 'blocked' }, { id: independent, status: 'ready' },
      ] });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      await writeFile(path.join(root, relativePath), media);
      await reopen(); await bind();
      const recall = await send({ kind: 'sequence-recall', setId: first });
      const next = randomUUID();
      expect(await send({ kind: 'sequence-continue', setId: first, planId: next,
        expectedReceiptId: recall.data.sequence.receiptId })).toMatchObject({ ok: true });
      const ready = await readStatus(next, 'ready');
      expect(ready).toMatchObject({ completed: 3, reusedSteps: 1, recalculatedSteps: 2, steps: [
        { id: producer, status: 'ready', output: { property: 'propLayerId', value: propId, version: expect.any(String) } },
        { id: consumer, status: 'ready', consumed: { producerStepId: producer, property: 'propLayerId', version: expect.any(String) } },
        { id: independent, status: 'ready' },
      ] });
      expect(ready.steps[0].output.version).toBe(ready.steps[1].consumed.version);
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers.some(row => row.id === propId)).toBe(false);
      const original = editorProjectStore.getSnapshot()!.project;
      const changedFile = path.join(root, withRig ? 'assets/part-15.png' : relativePath);
      const savedImage = await readFile(changedFile);
      await writeFile(changedFile, Buffer.from('changed after rehearsal'));
      expect(await send({ kind: 'confirm', setId: next, candidateId: ready.candidate.id })).toMatchObject({ ok: false });
      expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(original.shots);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      await writeFile(changedFile, savedImage);
      expect(await send({ kind: 'confirm', setId: next, candidateId: ready.candidate.id })).toMatchObject({ ok: true, data: { changed: true } });
      const layers = editorProjectStore.getSnapshot()!.project.shots[0]!.layers;
      expect(layers.find(row => row.id === propId)).toMatchObject({ x: 320, y: 420, source: { kind: 'asset', assetId },
        shotMotion: { tracks: expect.arrayContaining([expect.objectContaining({ property: 'transform.offsetX', keys: expect.arrayContaining([
          expect.objectContaining({ timeMs: 500, value: 60 })]) })]) } });
      if (withRig) expect(layers.find(row => row.id === fixture.layerId)?.shotMotion?.tracks).toContainEqual(
        expect.objectContaining({ target: expect.objectContaining({ kind: 'character-bone', boneId }), property: 'transform.rotationDeg',
          keys: expect.arrayContaining([expect.objectContaining({ timeMs: 500, value: 20 })]) }));
      expect(layers.find(row => row.id === IDS.layerAsset)).toEqual(original.shots[0]!.layers.find(row => row.id === IDS.layerAsset));
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(original.shots);
      if (withRig) return;
      // A successful native producer can be retained when its consumer fails.
      // A same-name existing prop is not the produced object.
      await reopen(); await bind();
      const failedPlan = randomUUID();
      expect(await startGraph(failedPlan, [place, { ...key, layerId: IDS.layerAsset }, face])).toMatchObject({ ok: true });
      const failed = await readStatus(failedPlan, 'failed');
      expect(failed).toMatchObject({ completed: 2, failureRetention: 'retained', steps: [
        { id: producer, status: 'ready', output: { value: propId } }, { id: consumer, status: 'failed' },
        { id: independent, status: 'ready' },
      ] });
      expect(failed.steps[1].consumed).toBeUndefined();
      await reopen(); await bind();
      const retained = await send({ kind: 'sequence-recall', setId: failedPlan });
      expect(retained).toMatchObject({ ok: true, data: { reusableSteps: 2 } });
      const collision = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({
        ...shot, layers: [...shot.layers, { ...shot.layers.find(row => row.id === IDS.layerAsset)!, id: propId }],
      })) });
      await projects.save(root, collision); await reopen(); await bind();
      expect(await send({ kind: 'sequence-continue', setId: failedPlan, planId: randomUUID(),
        expectedReceiptId: retained.data.sequence.receiptId, replacement: key }))
        .toMatchObject({ ok: true, data: { status: 'sequence-suffix-conflict', step: 1 } });
      expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(collision.shots);
      // Use the real output, not a newly created or similarly named one.
      await projects.save(root, base); await reopen(); await bind();
      const finish = randomUUID();
      expect(await send({ kind: 'sequence-continue', setId: failedPlan, planId: finish,
        expectedReceiptId: retained.data.sequence.receiptId, replacement: key })).toMatchObject({ ok: true });
      const finished = await readStatus(finish, 'ready');
      expect(finished).toMatchObject({ completed: 3, reusedSteps: 2, recalculatedSteps: 1 });
      expect(finished.steps[0].output).toEqual(failed.steps[0].output);
      expect(finished.steps[1].consumed.version).toBe(finished.steps[0].output.version);
      expect(await send({ kind: 'release', setId: finish })).toMatchObject({ ok: true });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(base.shots);
      const positionedPlan = randomUUID();
      expect(await startGraph(positionedPlan, [place, {
        name: 'layer.edit', shotId: IDS.shot, layerId: propId,
        edit: { kind: 'transform', mode: 'absolute', scope: 'base', transform: { x: 720, y: 360 } },
      }, face])).toMatchObject({ ok: true });
      const positioned = await readStatus(positionedPlan, 'ready');
      expect(positioned.steps[1].consumed.version).toBe(positioned.steps[0].output.version);
      expect(await send({ kind: 'confirm', setId: positionedPlan, candidateId: positioned.candidate.id }))
        .toMatchObject({ ok: true, data: { changed: true } });
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find(row => row.id === propId))
        .toMatchObject({ source: { kind: 'asset', assetId }, x: 720, y: 360 });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      expect(editorProjectStore.undo()).toBe(true);
      return;
    }
    if (scenario === 'damaged-image') {
      // Retained independent branches survive one corrupt registered image.
      // Continuing does not bypass material verification or expose a candidate.
      await reopen(); await bind();
      const mediaGraphId = randomUUID(), rootStep = randomUUID(), childStep = randomUUID(), faceStep = randomUUID(), badStep = randomUUID();
      const mediaSteps = [{ id: rootStep, dependsOn: [] }, { id: childStep, dependsOn: [rootStep] },
        { id: faceStep, dependsOn: [] }, { id: badStep, dependsOn: [] }];
      expect(await send({ kind: 'start-sequence', planId: mediaGraphId, goal: '局部缺件续排', shotIds: [IDS.shot],
        steps: mediaSteps, variant: { label: '素材依赖', operations: [rootKey,
          { ...rootKey, edit: { ...rootKey.edit, timeMs: 1000 } }, face, { ...bone, layerId: randomUUID() }] } })).toMatchObject({ ok: true });
      expect(await readStatus(mediaGraphId, 'failed')).toMatchObject({ completed: 3, failureRetention: 'retained' });
      const firstRecall = await send({ kind: 'sequence-recall', setId: mediaGraphId });
      if (!firstRecall.ok) throw Error(firstRecall.message);
      const sourceLayer = project.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!;
      if (sourceLayer.source.kind !== 'asset') throw Error('fixture source');
      const assetId = sourceLayer.source.assetId;
      const imagePath = path.join(root, project.assets.find(asset => asset.id === assetId)!.relativePath);
      const imageBytes = await readFile(imagePath);
      await writeFile(imagePath, Buffer.from('damaged content'));
      await reopen(); await bind();
      const damagedResume = randomUUID();
      expect(await send({ kind: 'sequence-continue', setId: mediaGraphId,
        expectedReceiptId: (firstRecall.data.sequence as { receiptId: string }).receiptId, planId: damagedResume, replacement: bone })).toMatchObject({ ok: true });
      expect(await readStatus(damagedResume, 'failed')).toMatchObject({ completed: 2, reusedSteps: 1, failureRetention: 'retained',
        steps: [{ id: rootStep, status: 'failed' }, { id: childStep, status: 'blocked' },
          { id: faceStep, status: 'ready' }, { id: badStep, status: 'ready' }] });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      const secondRecall = await send({ kind: 'sequence-recall', setId: damagedResume });
      if (!secondRecall.ok) throw Error(secondRecall.message);
      await writeFile(imagePath, imageBytes);
      await reopen(); await bind();
      const repairedResume = randomUUID();
      expect(await send({ kind: 'sequence-continue', setId: damagedResume, planId: repairedResume,
        expectedReceiptId: (secondRecall.data.sequence as { receiptId: string }).receiptId })).toMatchObject({ ok: true });
      const repaired = await readStatus(repairedResume, 'ready');
      expect(repaired).toMatchObject({ completed: 4, reusedSteps: 2, recalculatedSteps: 2 });
      expect(await send({ kind: 'confirm', setId: repairedResume, candidateId: (repaired.candidate as { id: string }).id }))
        .toMatchObject({ ok: true, data: { status: 'confirmed', changed: true } });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      return;
    }
    const operations = [...Array.from({length: 11}, (_, i) => ({ ...rootKey, edit: { ...rootKey.edit,
      values: { 'transform.offsetX': i + 1 } } })), bone, face, { ...bone, layerId: randomUUID() },
      { ...face, edit: { ...face.edit, timeMs: 1000 } }];
    expect(await send({ kind: 'start-sequence', planId, goal: '跨批混合', shotIds: [IDS.shot], variant: { label: '腿和脸', operations } }))
      .toMatchObject({ ok: true });
    expect(await readStatus(planId, 'failed')).toMatchObject({ completed: 13, failureRetention: 'retained', failure: { step: 14 } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    const manualFace = new CharacterNodeMotionService().apply(project, { shotId: IDS.shot, layerId: IDS.layerChar,
      nodeId: 'face', timeMs: 125, autoKey: true, keySpace: 'relative' }, { 'transform.offsetX': 80 });
    // This other actor's expression event is a real same-shot dependency
    // for the face step only, not the independent prop or bone actor.
    const expressionId = randomUUID();
    const manual = ProjectSchema.parse({ ...manualFace, shots: manualFace.shots.map(shot => shot.id !== IDS.shot ? shot : {
      ...shot, timelineEvents: [...shot.timelineEvents, { id: expressionId, type: 'expression', layerId: IDS.layerChar,
        expressionId: IDS.expressionAngry, startMs: 250, endMs: 750 }],
    }) });
    await projects.save(root, manual); await reopen(); await bind();
    const recalled = await send({ kind: 'sequence-recall', setId: planId });
    expect(recalled).toMatchObject({ ok: true, data: { reusablePrefix: 13, sequence: { completed: 13 } } });
    if (!recalled.ok) throw Error(recalled.message);
    const receipt = recalled.data.sequence as { receiptId: string };
    const replacement = { ...bone, edit: { ...bone.edit, timeMs: 750 } };
    // No failed preview ever wrote the formal Project. An independently
    // authored intermediate value equal to step one's proposal is still
    // a hand edit and must not be overwritten by steps two through eleven.
    const intermediate = new LayerMotionService().pastePoseSnapshot(manual,
      { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500 }, { 'transform.offsetX': 1 });
    await projects.save(root, intermediate); await reopen(); await bind();
    const intermediateId = randomUUID();
    expect(await send({ kind: 'sequence-continue', setId: planId, expectedReceiptId: receipt.receiptId, planId: intermediateId, replacement })).toMatchObject({ ok: true });
    const intermediateFailure = await readStatus(intermediateId, 'failed');
    expect(intermediateFailure).toMatchObject({ conflict: { step: 1, current: expect.any(Array), proposed: expect.any(Array) } });
    const collision = intermediateFailure.conflict as { current: unknown; proposed: unknown };
    expect(collision.current).toEqual(collision.proposed);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(intermediate.shots);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    // The fifteenth key was never executed. Its verified admission state
    // was empty; a later manual key at that native target cannot be lost.
    const suffixEdit = new CharacterNodeMotionService().apply(manual, { shotId: IDS.shot, layerId: IDS.layerChar,
      nodeId: 'face', timeMs: 1000, autoKey: true, keySpace: 'relative' }, { 'transform.offsetX': 66 });
    await projects.save(root, suffixEdit); await reopen(); await bind();
    expect(await send({ kind: 'sequence-continue', setId: planId, expectedReceiptId: receipt.receiptId,
      planId: randomUUID(), replacement })).toMatchObject({ ok: true, data: { status: 'sequence-suffix-conflict',
        step: 15, before: [], current: expect.any(Array) } });
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(suffixEdit.shots);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    const conflictProject = new CharacterBoneService().applyBonePose(manual, { shotId: IDS.shot, layerId: fixture.layerId, boneId,
      timeMs: 500, autoKey: true }, { 'transform.rotationDeg': 44 });
    await projects.save(root, conflictProject); await reopen(); await bind();
    const conflictId = randomUUID();
    expect(await send({ kind: 'sequence-continue', setId: planId, expectedReceiptId: receipt.receiptId, planId: conflictId, replacement })).toMatchObject({ ok: true });
    expect(await readStatus(conflictId, 'failed')).toMatchObject({ conflict: { step: 12, before: expect.any(Array), current: expect.any(Array), proposed: expect.any(Array) } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    await reopen(); await bind();
    const recalledConflict = await send({ kind: 'sequence-recall', setId: conflictId });
    expect(recalledConflict).toMatchObject({ ok: true, data: { reusablePrefix: 0, sequence: {
      mixedRetryRequiresNewPlan: true, mixedConflict: { step: 12, before: expect.any(Array), current: expect.any(Array), proposed: expect.any(Array) },
    } } });
    if (!recalledConflict.ok) throw Error(recalledConflict.message);
    const conflictReceiptId = (recalledConflict.data.sequence as { receiptId: string }).receiptId;
    for (const correction of [{}, { replacement: bone }]) {
      expect(await send({ kind: 'sequence-continue', setId: conflictId, expectedReceiptId: conflictReceiptId,
        planId: randomUUID(), ...correction })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
      await bind();
    }
    expect(await send({ kind: 'sequence-prepare-new', setId: conflictId, expectedReceiptId: conflictReceiptId,
      planId: randomUUID(), replacement: bone })).toMatchObject({ ok: true, data: { status: 'sequence-prepared-new', started: false } });
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(conflictProject.shots);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    await projects.save(root, manual); await reopen(); await bind();
    const continuationId = randomUUID();
    expect(await send({ kind: 'sequence-continue', setId: planId, expectedReceiptId: receipt.receiptId, planId: continuationId, replacement })).toMatchObject({ ok: true });
    const ready = await readStatus(continuationId, 'ready');
    expect(ready).toMatchObject({ reusedSteps: 12, recalculatedSteps: 1, completed: 15, candidate: { id: expect.any(String) } });
    const candidate = ready.candidate as { id: string };
    const before = editorProjectStore.getSnapshot()!;
    expect(await send({ kind: 'confirm', setId: continuationId, candidateId: candidate.id })).toMatchObject({ ok: true, data: { status: 'confirmed', changed: true } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const after = editorProjectStore.getSnapshot()!.project;
    const faceAt125 = (value: typeof after) => value.shots[0]!.layers.find(row => row.id === IDS.layerChar)?.shotMotion?.tracks
      .filter(track => track.target.kind === 'character-node').flatMap(track =>
        track.keys.filter(key => key.timeMs === 125).map(key => ({ property: track.property, key })));
    expect(faceAt125(before.project)).not.toHaveLength(0);
    expect(faceAt125(after)).toEqual(faceAt125(before.project));
    expect(after.shots[0]!.timelineEvents.find(event => event.id === expressionId)).toEqual(before.project.shots[0]!.timelineEvents.find(event => event.id === expressionId));
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(before.project.shots);

    // A missing first target blocks its explicit descendant but does not
    // prevent the independent actor from being privately evaluated and retained.
    await reopen(); await bind();
    const graphId = randomUUID(), missing = randomUUID(), descendant = randomUUID(), independent = randomUUID();
    const graphOps = [{ ...bone, layerId: randomUUID() }, { ...bone, edit: { ...bone.edit, timeMs: 750 } }, face];
    const steps = [{ id: missing, dependsOn: [] }, { id: descendant, dependsOn: [missing] }, { id: independent, dependsOn: [] }];
    expect(await send({ kind: 'start-sequence', planId: graphId, goal: '依赖续排', shotIds: [IDS.shot],
      steps, variant: { label: '独立表演', operations: graphOps } })).toMatchObject({ ok: true });
    expect(await readStatus(graphId, 'failed')).toMatchObject({ completed: 1, failureRetention: 'retained', failure: { step: 1 },
      steps: [{ id: missing, status: 'failed' }, { id: descendant, status: 'blocked' }, { id: independent, status: 'ready' }] });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    await reopen(); await bind();
    const graphRecall = await send({ kind: 'sequence-recall', setId: graphId });
    expect(graphRecall).toMatchObject({ ok: true, data: { reusablePrefix: 0, reusableSteps: 1, sequence: { completed: 1, stepStates: expect.any(Array) } } });
    if (!graphRecall.ok) throw Error(graphRecall.message);
    // Corrected first step may legitimately target a retained later key.
    // Preserve the untouched official admission check while recalculating that dependent.
    const overlapResume = randomUUID();
    expect(await send({ kind: 'sequence-continue', setId: graphId,
      expectedReceiptId: (graphRecall.data.sequence as { receiptId: string }).receiptId, planId: overlapResume,
      replacement: { ...face, edit: { ...face.edit, values: { 'transform.offsetX': 3 } } } })).toMatchObject({ ok: true });
    expect(await readStatus(overlapResume, 'ready')).toMatchObject({ completed: 3, reusedSteps: 0, recalculatedSteps: 3 });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    const graphResume = randomUUID();
    expect(await send({ kind: 'sequence-continue', setId: graphId,
      expectedReceiptId: (graphRecall.data.sequence as { receiptId: string }).receiptId, planId: graphResume, replacement: bone }))
      .toMatchObject({ ok: true });
    const graphReady = await readStatus(graphResume, 'ready');
    expect(graphReady).toMatchObject({ completed: 3, reusedSteps: 1, recalculatedSteps: 2 });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(await send({ kind: 'confirm', setId: graphResume, candidateId: (graphReady.candidate as { id: string }).id }))
      .toMatchObject({ ok: true, data: { status: 'confirmed', changed: true } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

    // The output of the native producer, not the placeholder numeric input,
    // drives a distinct frame. Persist and reopen the failed graph checkpoint.
    await reopen(); await bind();
    const outputPlan = randomUUID(), produces = randomUUID(), consumes = randomUUID(), independentKey = randomUUID();
    const property = 'transform.rotationDeg';
    const outputSteps = [{ id: produces, dependsOn: [], outputProperty: property },
      { id: consumes, dependsOn: [produces], input: { producerStepId: produces, property } },
      { id: independentKey, dependsOn: [] }];
    expect(await send({ kind: 'start-sequence', planId: outputPlan, goal: '原生输出续排', shotIds: [IDS.shot], steps: outputSteps,
      variant: { label: '绑定确切输出', operations: [{ ...bone, layerId: randomUUID() },
        { ...face, edit: { ...face.edit, timeMs: 750, values: { [property]: 999 } } }, rootKey] } })).toMatchObject({ ok: true });
    expect(await readStatus(outputPlan, 'failed')).toMatchObject({ completed: 1, failureRetention: 'retained' });
    await reopen(); await bind();
    const retainedOutput = await send({ kind: 'sequence-recall', setId: outputPlan });
    if (!retainedOutput.ok) throw Error(retainedOutput.message);
    const outputResume = randomUUID();
    expect(await send({ kind: 'sequence-continue', setId: outputPlan, planId: outputResume,
      expectedReceiptId: (retainedOutput.data.sequence as { receiptId: string }).receiptId, replacement: bone })).toMatchObject({ ok: true });
    const outputReady = await readStatus(outputResume, 'ready');
    expect(outputReady).toMatchObject({ reusedSteps: 1, recalculatedSteps: 2, steps: [
      { id: produces, status: 'ready', output: { property, value: 20, version: expect.any(String) } },
      { id: consumes, status: 'ready', consumed: { producerStepId: produces, property, version: expect.any(String) } },
      { id: independentKey, status: 'ready' },
    ] });
    const outputRows = outputReady.steps as { output?: { version: string }; consumed?: { version: string } }[];
    expect(outputRows[0]!.output!.version).toBe(outputRows[1]!.consumed!.version);
    expect(await send({ kind: 'confirm', setId: outputResume, candidateId: (outputReady.candidate as { id: string }).id }))
      .toMatchObject({ ok: true, data: { status: 'confirmed', changed: true } });
    const actualOutputTracks = editorProjectStore.getSnapshot()!.project.shots.find(row => row.id === IDS.shot)!
      .layers.find(row => row.id === IDS.layerChar)?.shotMotion?.tracks
      .filter(track => track.target.kind === 'character-node' && track.property === property);
    expect(actualOutputTracks).toEqual(expect.arrayContaining([expect.objectContaining({
      keys: expect.arrayContaining([expect.objectContaining({ timeMs: 750, value: 20 })]),
    })]));
    // A successful producer retained before consumer failure survives reopening;
    // it is revalidated/reused from the native checkpoint, not replayed by name.
    await reopen(); await bind();
    const laterFailure = randomUUID();
    const inputFace = { ...face, edit: { ...face.edit, timeMs: 750, values: { [property]: 999 } } };
    expect(await send({ kind: 'start-sequence', planId: laterFailure, goal: '留存实际产物', shotIds: [IDS.shot], steps: outputSteps,
      variant: { label: '末步缺件', operations: [bone, { ...inputFace, layerId: randomUUID() }, rootKey] } })).toMatchObject({ ok: true });
    const failedOutput = await readStatus(laterFailure, 'failed');
    expect(failedOutput).toMatchObject({ completed: 2, failureRetention: 'retained', steps: [
      { id: produces, status: 'ready', output: { value: 20, property } }, { id: consumes, status: 'failed' }, { id: independentKey, status: 'ready' },
    ] });
    await reopen(); await bind();
    const recallOutput = await send({ kind: 'sequence-recall', setId: laterFailure });
    if (!recallOutput.ok) throw Error(recallOutput.message);
    expect(recallOutput.data).toMatchObject({ reusableSteps: 2, sequence: { stepStates: [
      { id: produces, output: { value: 20, property } }, { id: consumes, status: 'failed' }, { id: independentKey, status: 'ready' },
    ] } });
    const laterResume = randomUUID();
    expect(await send({ kind: 'sequence-continue', setId: laterFailure, planId: laterResume, replacement: inputFace,
      expectedReceiptId: (recallOutput.data.sequence as { receiptId: string }).receiptId })).toMatchObject({ ok: true });
    const laterReady = await readStatus(laterResume, 'ready');
    expect(laterReady).toMatchObject({ reusedSteps: 2, recalculatedSteps: 1, completed: 3 });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    // Effective face space has a non-neutral authored placement (offsetX 10).
    // The native editor backsolves this input, so its actual relative key cannot
    // claim it consumed the exact upstream authored numeric value unchanged.
    const transformed = randomUUID(), upstreamOffset = 'transform.offsetX';
    expect(await send({ kind: 'start-sequence', planId: transformed, goal: '不接受转换后的伪消费', shotIds: [IDS.shot],
      steps: [{ id: produces, dependsOn: [], outputProperty: upstreamOffset },
        { id: consumes, dependsOn: [produces], input: { producerStepId: produces, property: upstreamOffset } },
        { id: independentKey, dependsOn: [] }],
      variant: { label: '非中性脸部定位', operations: [rootKey,
        { ...face, edit: { ...face.edit, timeMs: 750, space: 'effective', values: { [upstreamOffset]: 999 } } }, bone] },
    })).toMatchObject({ ok: true });
    const transformedStatus = await readStatus(transformed, 'failed');
    expect(transformedStatus).toMatchObject({ completed: 2, failure: { step: 2, message: expect.stringContaining('上游不同') },
      steps: [{ id: produces, status: 'ready', output: { value: 1 } }, { id: consumes, status: 'failed' }, { id: independentKey, status: 'ready' }],
    });
    expect(transformedStatus.candidate).toBeUndefined();
    expect((transformedStatus.steps as { consumed?: unknown }[])[1]!.consumed).toBeUndefined();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    // Native fresh controller output supplies its actual actor-group ID to
    // the later relocation; a failed independent branch retains both.
    await reopen(); await bind();
    const controllerId=randomUUID(), controllerProducer=randomUUID(), controllerConsumer=randomUUID(), missingStep=randomUUID();
    const controllerPlan=randomUUID();
    const group={name:'layer.controller.create-and-bind',shotId:IDS.shot,timeMs:0,controllerLayerId:controllerId,
      actors:[{layerId:IDS.layerChar,characterId:IDS.character}]};
    const relocate={name:'layer.edit',shotId:IDS.shot,layerId:controllerId,
      edit:{kind:'transform',mode:'absolute',scope:'base',transform:{x:321,y:222}}};
    const controllerSteps=[{id:controllerProducer,dependsOn:[],outputProperty:'controllerLayerId'},
      {id:controllerConsumer,dependsOn:[controllerProducer],input:{producerStepId:controllerProducer,property:'controllerLayerId'}},
      {id:missingStep,dependsOn:[]}];
    expect(await send({kind:'start-sequence',planId:controllerPlan,goal:'原生角色组续排',shotIds:[IDS.shot],steps:controllerSteps,
      variant:{label:'实际控制层',operations:[group,relocate,{...rootKey,layerId:randomUUID()}]}})).toMatchObject({ok:true});
    const groupFailed=await readStatus(controllerPlan,'failed');
    expect(groupFailed).toMatchObject({completed:2,failureRetention:'retained',steps:[
      {id:controllerProducer,status:'ready',output:{value:controllerId,version:expect.any(String)}},
      {id:controllerConsumer,status:'ready',consumed:{producerStepId:controllerProducer,version:expect.any(String)}},
      {id:missingStep,status:'failed'}]});
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers.some(row=>row.id===controllerId)).toBe(false);
    await reopen(); await bind();
    const retainedGroup=await send({kind:'sequence-recall',setId:controllerPlan});
    if (!retainedGroup.ok) throw Error(retainedGroup.message);
    const groupBase = editorProjectStore.getSnapshot()!.project;
    const manualGroup = ProjectSchema.parse({...groupBase,shots:groupBase.shots.map(row=>({...row,layers:row.layers.map(layer=>
      layer.id===IDS.layerChar ? {...layer,x:layer.x+9} : layer)}))});
    await projects.save(root,manualGroup); await reopen(); await bind();
    expect(await send({kind:'sequence-continue',setId:controllerPlan,planId:randomUUID(),
      expectedReceiptId:retainedGroup.data.sequence.receiptId,replacement:rootKey})).toMatchObject({ok:true,data:{status:'sequence-suffix-conflict',step:1}});
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(manualGroup.shots);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    await projects.save(root,groupBase); await reopen(); await bind();
    const groupResume=randomUUID();
    expect(await send({kind:'sequence-continue',setId:controllerPlan,planId:groupResume,
      expectedReceiptId:retainedGroup.data.sequence.receiptId,replacement:rootKey})).toMatchObject({ok:true});
    const groupReady=await readStatus(groupResume,'ready');
    expect(groupReady).toMatchObject({completed:3,reusedSteps:2,recalculatedSteps:1});
    expect(await send({kind:'confirm',setId:groupResume,candidateId:(groupReady.candidate as {id:string}).id}))
      .toMatchObject({ok:true,data:{changed:true}});
    const nativeGroup=editorProjectStore.getSnapshot()!.project.shots[0]!;
    expect(nativeGroup.layers.find(row=>row.id===controllerId)).toMatchObject({source:{kind:'control'},x:321,y:222});
    expect(nativeGroup.layers.find(row=>row.id===IDS.layerChar)?.parentLayerId).toBe(controllerId);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers.some(row=>row.id===controllerId)).toBe(false);



  } finally {
    client.stop(); wire.stop(); editorProjectStore.clear(); vi.unstubAllGlobals();
    await rm(dir, { force: true, recursive: true });
  }
}, 25_000);

it('pins formal cross-batch sources and rechecks actual media before native merge and adoption', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-cross-batch-media-'));
  const root = path.join(dir, 'grid.pandastage'), projects = new ProjectService();
  const created = await projects.create(root, { name: '跨批素材核对' });
  const fixture = buildProject();
  const png = await readFile('tests/fixtures/assets/熊猫 图片.png');
  const assets = await Promise.all(fixture.assets.map(async asset => {
    const relativePath = 'assets/' + asset.relativePath;
    await writeFile(path.join(root, relativePath), png);
    return { ...asset, relativePath, width: 16, height: 12, sha256: createHash('sha256').update(png).digest('hex') };
  }));
  const audioId = randomUUID(), replacementId = randomUUID(), clipId = randomUUID();
  const wave = Buffer.alloc(44 + 16000);
  wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(16000, 28); wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34); wave.write('data', 36); wave.writeUInt32LE(16000, 40);
  const replacementWave = Buffer.from(wave); replacementWave.writeInt16LE(1234, 44);
  const changedWave = Buffer.from(wave); changedWave.writeInt16LE(-1234, 44);
  const replacementFile = path.join(root, 'assets/replacement.wav');
  await writeFile(path.join(root, 'assets/original.wav'), wave);
  await writeFile(replacementFile, replacementWave);
  // Replacement is intentionally absent from original scene closure.
  await projects.save(root, ProjectSchema.parse({ ...fixture, id: created.project.id,
    assets: [...assets,
      { id: audioId, kind: 'audio', name: '原声', relativePath: 'assets/original.wav', mimeType: 'audio/wav', durationMs: 1000,
        sha256: createHash('sha256').update(wave).digest('hex') },
      { id: replacementId, kind: 'audio', name: '新声', relativePath: 'assets/replacement.wav', mimeType: 'audio/wav', durationMs: 1000,
        sha256: createHash('sha256').update(replacementWave).digest('hex') }],
    shots: fixture.shots.map(shot => ({ ...shot, audioClips: [{ id: clipId, assetId: audioId, name: '巴掌',
      role: 'sfx', startMs: 0, endMs: 400, offsetMs: 0, volume: 1 }] })),
  }));
  editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
  const initial = editorProjectStore.getSnapshot()!, instanceId = editorProjectStore.getProjectInstanceId()!;
  const wire = await openWire(dir, request => {
    const result = executeDesktopAutomation(request, () => true);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    return result;
  }, undefined, () => true, currentRoot => currentRoot === root ? {
    ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId()!, dirty: false,
  } : null);
  const session = { sessionId: wire.sessionId, projectId: initial.project.id, instanceId };
  const gui = (action: object) => wire.rehearsal({ name: 'rehearsal', session, action });
  const expectedRevision = initial.revision;
  const start = async (declaration: object) => {
    const setId = randomUUID();
    expect(await gui({ kind: 'start-batch', planId: setId, expectedRevision, goal: '跨批', shotIds: [IDS.shot], ...declaration }))
      .toMatchObject({ ok: true, data: { mediaEvidence: 'actual-file-digests' } });
    const page = await gui({ kind: 'batch-status', setId });
    if (!page.ok) throw Error(page.message);
    const candidateId = (page.data.rows as { id: string }[])[0]!.id;
    expect(await gui({ kind: 'batch-advance', setId, expectedRevision, candidateIds: [candidateId] }))
      .toMatchObject({ ok: true, data: { ready: 1 } });
    return { setId, candidateVersion: 1, pick: { candidateId, scope: { shotIds: [IDS.shot] } } };
  };
  try {
    const position = await start({ grid: { version: 1, labelPrefix: '位移', sampling: { kind: 'uniform', count: 1 },
      axes: [{ kind: 'layer-root-key', label: '位移', shotId: IDS.shot, layerId: IDS.layerAsset,
        timeMs: 500, property: 'transform.offsetX', values: [72, 80] }] } });
    const camera = await start({ variants: [{ label: '机位', operations: [
      { name: 'camera.edit', shotId: IDS.shot, edit: { kind: 'mode', mode: 'manual' } },
      { name: 'camera.edit', shotId: IDS.shot, edit: { kind: 'key.set', timeMs: 500, changes: { zoom: 1.35 } } },
      { name: 'audio.edit', shotId: IDS.shot, clipId, edit: { kind: 'replace-source', assetId: replacementId } },
    ] }] });
    const combine = { kind: 'combine-batches', label: '跨批合版', expectedRevision, picks: [position, camera] };
    const file = path.join(root, assets.find(asset => asset.id === IDS.assetBg)!.relativePath);
    const altered = encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(8, 9, 10, 255) });
    await writeFile(file, altered);
    expect(await gui(combine)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    await writeFile(file, png);
    await writeFile(replacementFile, changedWave);
    expect(await gui(combine)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    await writeFile(replacementFile, replacementWave);
    expect(await gui({ ...combine, picks: [{ ...position, candidateVersion: 2 }, camera] })).toMatchObject({ ok: false });
    const merged = await gui(combine);
    expect(merged, JSON.stringify(merged)).toMatchObject({ ok: true, data: { mediaEvidence: 'actual-file-digests' } });
    if (!merged.ok) throw Error(merged.message);
    const candidateId = (merged.data.candidate as { id: string }).id;
    const bridge = merged.data.setId as string;
    expect(await gui({ kind: 'compare', setId: bridge, candidateIds: [candidateId] })).toMatchObject({ ok: true });
    expect(await gui({ kind: 'preview', setId: bridge, candidateId, shotId: IDS.shot })).toMatchObject({ ok: true });
    await writeFile(file, altered);
    expect(await gui({ kind: 'confirm', setId: bridge, candidateId, expectedRevision })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    await writeFile(file, png);
    await writeFile(replacementFile, changedWave);
    expect(await gui({ kind: 'confirm', setId: bridge, candidateId, expectedRevision })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    await writeFile(replacementFile, replacementWave);
    expect(await gui({ kind: 'confirm', setId: bridge, candidateId, expectedRevision }))
      .toMatchObject({ ok: true, data: { changed: true } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.getSnapshot()?.project.shots[0]?.audioClips?.[0]?.assetId).toBe(replacementId);
  } finally { wire.stop(); editorProjectStore.clear(); await rm(dir, { recursive: true, force: true }); }
});

it('invalidates only isolated changed grid artwork rows and preserves original independent candidates', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-grid-isolated-media-'));
  const root = path.join(dir, 'grid.pandastage'), projects = new ProjectService();
  const created = await projects.create(root, { name: '独立画稿核对' });
  const fixture = buildProject();
  const png = await readFile('tests/fixtures/assets/熊猫 图片.png');
  const originalAsset = fixture.assets.find(asset => asset.id === IDS.assetBg)!;
  const alternatives = [randomUUID(), randomUUID()];
  const alternateBytes = alternatives.map((_, i) => encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(100 + i, 8, 9, 255) }));
  const assets = await Promise.all([...fixture.assets,
    ...alternatives.map((id, i) => ({ ...originalAsset, id, name: '画稿' + i, relativePath: 'alt-' + i + '.png' })),
  ].map(async asset => {
    const relativePath = 'assets/' + asset.relativePath;
    const bytes = alternateBytes[alternatives.findIndex(id => id === asset.id)] ?? png;
    await writeFile(path.join(root, relativePath), bytes);
    return { ...asset, relativePath, sha256: createHash('sha256').update(bytes).digest('hex') };
  }));
  const adjacentId = randomUUID(), adjacentBackgroundId = randomUUID();
  const adjacent = { ...fixture.shots[0]!, id: adjacentId, name: '相邻镜头', backgroundLayerId: adjacentBackgroundId,
    layers: fixture.shots[0]!.layers.filter(layer => layer.id === IDS.layerBg).map(layer => ({
      ...layer, id: adjacentBackgroundId, source: { kind: 'asset', assetId: alternatives[0] },
    })), timelineEvents: [] };
  await projects.save(root, ProjectSchema.parse({ ...fixture, id: created.project.id, assets, shots: [...fixture.shots, adjacent] }));
  editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
  const initial = editorProjectStore.getSnapshot()!, instanceId = editorProjectStore.getProjectInstanceId()!;
  const startWire = () => openWire(dir, request => {
    const result = executeDesktopAutomation(request, () => true);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false,
      lifecycleAvailable: true, visualAvailable: true,
    };
    return result;
  }, undefined, () => true, currentRoot => currentRoot === root ? {
    ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId()!, dirty: false,
  } : null);
  let wire = await startWire();
  let session = { sessionId: wire.sessionId, projectId: initial.project.id, instanceId };
  const gui = (action: object) => wire.rehearsal({ name: 'rehearsal', session, action });
  const setId = randomUUID(), expectedRevision = initial.revision;
  try {
    expect(await gui({ kind: 'start-batch', planId: setId, expectedRevision, goal: '实际独立换源', shotIds: [IDS.shot],
      grid: { version: 1, labelPrefix: '画稿', sampling: { kind: 'random', count: 4, seed: 7 }, axes: [
        { kind: 'artwork-source', label: '素材', shotId: IDS.shot, layerId: IDS.layerAsset,
          originalAssetId: IDS.assetBg, values: alternatives },
        { kind: 'layer-root-key', label: '位移', shotId: IDS.shot, layerId: IDS.layerAsset,
          timeMs: 500, property: 'transform.offsetX', values: [10, 20] },
      ] } })).toMatchObject({ ok: true });
    const page = await gui({ kind: 'batch-status', setId });
    if (!page.ok) throw Error(page.message);
    const rows = page.data.rows as { id: string; gridRow: { number: number; sourceNumber: number; parameters: { label: string; value: string | number }[] } }[];
    const invalid = rows.filter(row => row.gridRow.parameters.some(param => param.value === alternatives[0]));
    const preserved = rows.filter(row => !invalid.includes(row));
    const prepared = await gui({ kind: 'batch-advance', setId, expectedRevision, candidateIds: rows.map(row => row.id) });
    expect(prepared, JSON.stringify(prepared)).toMatchObject({ ok: true, data: { ready: 4 } });
    const changedFile = path.join(root, assets.find(asset => asset.id === alternatives[0])!.relativePath);
    await writeFile(changedFile, encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(2, 3, 4, 255) }));
    const refresh = { kind: 'batch-refresh-media', setId, expectedRevision, expectedBaseline: page.data.baselineDigest,
      changedAssetIds: [alternatives[0]] };
    expect(await gui(refresh)).toMatchObject({ ok: true, data: { status: 'batch-media-refreshed',
      invalidatedRows: invalid.map(row => expect.objectContaining({ id: row.id, status: 'released', gridRow: row.gridRow })),
      preservedIds: preserved.map(row => row.id), retainedOriginalMediaPin: true } });
    const preview = await gui({ kind: 'preview', setId, candidateId: preserved[0]!.id, shotId: IDS.shot });
    expect(preview, JSON.stringify(preview)).toMatchObject({ ok: true });
    // The neighboring shot actually uses the damaged alternate. Merely
    // selecting a preserved candidate cannot authorize crossing into it.
    const across = await gui({ kind: 'observe', setId, expectedRevision, jobId: randomUUID(),
      shotId: IDS.shot, candidateIds: [preserved[0]!.id],
      continuous: { projectTimeline: true, startFrame: 0, endFrame: 100 } });
    expect(across, JSON.stringify(across)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(await gui({ kind: 'preview', setId, candidateId: preserved[0]!.id, shotId: adjacentId }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(await gui({ kind: 'preview', setId, candidateId: invalid[0]!.id, shotId: IDS.shot })).toMatchObject({ ok: false });
    const rebuild = { kind: 'batch-rebuild', setId, expectedRevision, expectedBaseline: page.data.baselineDigest, number: invalid[0]!.gridRow.number };
    expect(await gui(rebuild)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    await writeFile(changedFile, alternateBytes[0]!);
    expect(await gui(rebuild)).toMatchObject({ ok: true, data: { rows: [expect.objectContaining({
      id: expect.not.stringContaining(invalid[0]!.id), gridRow: invalid[0]!.gridRow, status: 'ready' })] } });
    expect(editorProjectStore.getSnapshot()?.revision).toBe(expectedRevision);

    const compare = { kind: 'compare', setId, candidateIds: preserved.map(row => row.id), includeValues: true };
    const beforeReplace = await gui(compare);
    if (!beforeReplace.ok) throw Error(beforeReplace.message);

    // An actually imported immutable version is a distinct catalog asset,
    // not corrupted bytes re-certified under an existing UUID.
    const newAssetId = randomUUID(), relativePath = 'assets/alt-new.png';
    const newBytes = encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(225, 3, 9, 255) });
    await writeFile(path.join(root, relativePath), newBytes);
    const newProject = { ...initial.project, updatedAt: new Date().toISOString(), assets: [...initial.project.assets,
      { ...assets.find(asset => asset.id === alternatives[0])!, id: newAssetId, relativePath,
        sha256: createHash('sha256').update(newBytes).digest('hex') }] };
    editorProjectStore.updateProject(newProject, '注册新画稿版本');
    const revision = editorProjectStore.getSnapshot()!.revision;
    // The neighboring shot uses the old asset but is not part of the grid.
    const replacement = { kind: 'batch-replace-artwork', setId, expectedRevision: revision,
      expectedBaseline: page.data.baselineDigest, oldAssetId: alternatives[0], newAssetId };
    await writeFile(path.join(root, relativePath), png);
    expect(await gui(replacement)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    await writeFile(path.join(root, relativePath), newBytes);
    const replaced = await gui(replacement);
    expect(replaced, JSON.stringify(replaced)).toMatchObject({ ok: true, data: { status: 'batch-artwork-replaced',
      setId, revision, preservedIds: preserved.map(row => row.id), mediaEvidence: 'actual-file-digests',
      invalidatedRows: invalid.map(row => expect.objectContaining({ status: 'released', gridRow: {
        ...row.gridRow, parameters: row.gridRow.parameters.map(parameter =>
          parameter.value === alternatives[0] ? { ...parameter, value: newAssetId } : parameter),
      } })) } });
    if (!replaced.ok) throw Error(replaced.message);
    expect(await gui(compare)).toMatchObject({ ok: true, data: { baseRevision: revision,
      candidates: beforeReplace.data.candidates } });
    expect(await gui({ ...rebuild, expectedRevision })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(await gui({ kind: 'preview', setId, candidateId: preserved[0]!.id, shotId: IDS.shot })).toMatchObject({ ok: true });
    const newRow = await gui({ ...rebuild, expectedRevision: revision, expectedBaseline: replaced.data.baselineDigest });
    expect(newRow, JSON.stringify(newRow)).toMatchObject({ ok: true, data: { rows: [expect.objectContaining({
      status: 'ready', id: expect.not.stringContaining(invalid[0]!.id), gridRow: {
        ...invalid[0]!.gridRow, parameters: invalid[0]!.gridRow.parameters.map(parameter =>
          parameter.value === alternatives[0] ? { ...parameter, value: newAssetId } : parameter),
      } })] } });
    expect(editorProjectStore.getSnapshot()?.revision).toBe(revision);
    expect(editorProjectStore.getSnapshot()?.project.shots).toEqual(initial.project.shots);
    // Save the updated catalog and retain the native grid in the clean saved
    // project. Restart Main/Renderer and verify scope is still selected-shot.
    await projects.save(root, editorProjectStore.getSnapshot()!.project);
    const receiptId = randomUUID(), ranking = { allPrepared: true, maxNewMeasurements: 4,
      geometry: { shotId: IDS.shot, layerId: IDS.layerAsset, frameIndex: 12, target: { x: 0, y: 0 }, scalePx: 100, weight: 1 } };
    expect(await gui({ kind: 'batch-shortlist', setId, ranking, retainScreening: { receiptId, expectedRevision: revision } }))
      .toMatchObject({ ok: true });
    wire.stop();
    editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    wire = await startWire();
    const reopenedRevision = editorProjectStore.getSnapshot()!.revision;
    session = { sessionId: wire.sessionId, projectId: initial.project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const recalled = await gui({ kind: 'batch-screening-recall', receiptId, expectedRevision: reopenedRevision, verifyResume: true });
    expect(recalled, JSON.stringify(recalled)).toMatchObject({ ok: true, data: {
      resumeStatus: 'verified-restored-continuation-candidate', receipt: { replacedArtwork: true },
    } });
    expect(await gui({ kind: 'preview', setId, candidateId: preserved[0]!.id, shotId: IDS.shot })).toMatchObject({ ok: true });
    expect(await gui({ kind: 'observe', setId, expectedRevision: reopenedRevision, jobId: randomUUID(),
      shotId: IDS.shot, candidateIds: [preserved[0]!.id],
      continuous: { projectTimeline: true, startFrame: 0, endFrame: 100 } }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });

  } finally { wire.stop(); editorProjectStore.clear(); await rm(dir, { recursive: true, force: true }); }
});

it.each(['queue-cancel', 'before-dispatch'])('settles exact unstarted screening at zero cost, %s', async mode => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-screening-queued-cancel-'));
  const root = path.join(dir, 'grid.pandastage'), projects = new ProjectService();
  const created = await projects.create(root, { name: '原预算继续' });
  const fixture = buildProject();
  const originalAsset = fixture.assets.find(asset => asset.id === IDS.assetBg)!;
  const alternatives = [randomUUID(), randomUUID()];
  const raster = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) });
  const originalPng = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(180) });
  const assets = await Promise.all([...fixture.assets,
    ...alternatives.map((id, i) => ({ ...originalAsset, id, relativePath: 'epoch-' + i + '.png' })),
  ].map(async asset => {
    const relativePath = 'assets/' + asset.relativePath;
    const index = alternatives.findIndex(id => id === asset.id);
    const bytes = index < 0 ? originalPng : encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(100 + index) });
    await writeFile(path.join(root, relativePath), bytes);
    return { ...asset, relativePath, width: 2, height: 2, sha256: createHash('sha256').update(bytes).digest('hex') };
  }));
  await projects.save(root, ProjectSchema.parse({ ...fixture, id: created.project.id, assets }));
  let rendered = 0, releaseCapture!: () => void, enteredCapture!: () => void;
  const entered = new Promise<void>(resolve => { enteredCapture = resolve; });
  const captureGate = new Promise<void>(resolve => { releaseCapture = resolve; });
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw Error('expected formal capture'); },
    loadFormal: async request => ({ jobId: request.jobId, acknowledged: true }),
    renderFrame: async request => { enteredCapture(); await captureGate; rendered++; return { ...request, width: 2, height: 2, pngBytes: Uint8Array.from(raster) }; },
    cancelJob: () => true,
  };
  const reopen = async () => {
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const readLive = (currentRoot: string) => currentRoot === root ? {
      ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId()!, dirty: false,
    } : null;
    const observation = createDesktopFrameObservationJobs(new ExportService(renderer, new FileSystemService(dir)), readLive, dir);
    const wire = await openWire(dir, request => {
      const result = executeDesktopAutomation(request, () => true);
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false,
        lifecycleAvailable: true, visualAvailable: true,
      };
      return result;
    }, undefined, () => true, readLive, undefined, undefined, observation);
    const stop = wire.stop;
    wire.stop = () => { stop(); observation.cancelActiveCapture(); };
    const session = { sessionId: wire.sessionId, projectId: created.project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    return { wire, observation, session, gui: (action: object) => wire.rehearsal({ name: 'rehearsal', session, action }) };
  };
  let claimed!: () => void, releaseClaim!: () => void;
  const claimReached = new Promise<void>(resolve => { claimed = resolve; });
  const claimGate = new Promise<void>(resolve => { releaseClaim = resolve; });
  const draftsModule = await import('../../src/main/ipc/desktop-automation-rehearsal-drafts');
  const createDrafts = draftsModule.createRehearsalDraftStore;
  const spy = mode === 'before-dispatch' ? vi.spyOn(draftsModule, 'createRehearsalDraftStore').mockImplementationOnce(location => {
    const store = createDrafts(location);
    const reserve = store.updateScreeningObservations.bind(store);
    store.updateScreeningObservations = async (...args) => {
      const value = await reserve(...args);
      if (value) { claimed(); await claimGate; }
      return value;
    };
    return store;
  }) : undefined;
  let active = await reopen();
  spy?.mockRestore();
  const setId = randomUUID(), firstReceiptId = randomUUID();
  const ranking = { allPrepared: true, maxNewMeasurements: 4,
    geometry: { shotId: IDS.shot, layerId: IDS.layerAsset, frameIndex: 12, target: { x: 0, y: 0 }, scalePx: 100, weight: 1 } };
  const revision = () => editorProjectStore.getSnapshot()!.revision;
  const shortlist = (receiptId: string) => active.gui({ kind: 'batch-shortlist', setId, ranking,
    retainScreening: { receiptId, expectedRevision: revision() } });
  const observe = (jobId: string, receiptId: string, ids: string[], imageLimit = 1) => active.gui({
    kind: 'observe', setId, shotId: IDS.shot, jobId, expectedRevision: revision(), candidateIds: ids,
    candidateVersions: ids.map(id => ({ id, version: 1 })), samples: { kind: 'frames', frameIndexes: [12] },
    output: { width: 2, height: 2 }, screening: { receiptId, imageLimit, timeLimitMs: 60_000 },
  });
  const inspect = (receiptId: string, jobId: string) => active.gui({ kind: 'batch-screening-observation', receiptId, jobId, expectedRevision: revision() });
  try {
    expect(await active.gui({ kind: 'start-batch', planId: setId, expectedRevision: revision(), goal: '原预算继续',
      shotIds: [IDS.shot], grid: { version: 1, labelPrefix: '画稿', axes: [
        { kind: 'artwork-source', label: '素材', shotId: IDS.shot, layerId: IDS.layerAsset,
          originalAssetId: IDS.assetBg, values: alternatives },
        { kind: 'layer-root-key', label: '位移', shotId: IDS.shot, layerId: IDS.layerAsset,
          timeMs: 500, property: 'transform.offsetX', values: [10, 20] },
      ] } })).toMatchObject({ ok: true, data: { total: 4 } });
    const page = await active.gui({ kind: 'batch-status', setId });
    if (!page.ok) throw Error(page.message);
    const rows = page.data.rows as { id: string; gridRow: { number: number; parameters: { value: string | number }[] } }[];
    expect(await active.gui({ kind: 'batch-advance', setId, expectedRevision: revision(), candidateIds: rows.map(row => row.id) }))
      .toMatchObject({ ok: true, data: { ready: 4 } });
    expect(await shortlist(firstReceiptId)).toMatchObject({ ok: true, data: { screeningReceiptId: firstReceiptId, restartCheckpoint: 'retained' } });
    if (mode === 'before-dispatch') {
      const jobId = randomUUID(), assetFile = path.join(root, assets.find(asset => asset.id === IDS.assetBg)!.relativePath);
      const submitting = observe(jobId, firstReceiptId, [rows[0]!.id]);
      await claimReached;
      // Exact reservation exists, but native has not been called. Invalidate
      // the final actual-media check deterministically, then restore bytes.
      await writeFile(assetFile, raster);
      releaseClaim();
      expect(await submitting).toMatchObject({ ok: false, code: 'REVISION_CONFLICT',
        screeningAdmission: { jobId, status: 'not-admitted' } });
      expect(active.observation.has(jobId)).toBe(false);
      expect(rendered).toBe(0);
      expect(await inspect(firstReceiptId, jobId)).toMatchObject({ ok: true, data: { reservedPictures: 0,
        acquiredPictures: 0, stopReason: 'ready', jobs: [{ jobId, status: 'not-admitted', pictures: 0 }] } });
      await writeFile(assetFile, originalPng);
      expect(await observe(jobId, firstReceiptId, [rows[0]!.id])).toMatchObject({ ok: false });
      const fresh = randomUUID();
      expect(await observe(fresh, firstReceiptId, [rows[0]!.id])).toMatchObject({ ok: true });
      releaseCapture();
      await active.observation.whenSettled(fresh);
      expect(await inspect(firstReceiptId, fresh)).toMatchObject({ ok: true, data: { reservedPictures: 1,
        acquiredPictures: 1, jobs: [{ jobId, status: 'not-admitted' }, { jobId: fresh, status: 'historical-verified-bytes' }] } });
      expect(rendered).toBe(1);
      return;
    }
    const holder = randomUUID(), cancelledJob = randomUUID();
    const first = rows[0]!.id, second = rows[1]!.id;
    expect(await active.gui({ kind: 'observe', setId, shotId: IDS.shot, jobId: holder,
      expectedRevision: revision(), candidateIds: [first], candidateVersions: [{ id: first, version: 1 }],
      samples: { kind: 'frames', frameIndexes: [12] }, output: { width: 2, height: 2 } })).toMatchObject({ ok: true });
    await entered;
    expect(await observe(cancelledJob, firstReceiptId, [second])).toMatchObject({ ok: true });
    expect(await active.wire.observationControl({ operation: 'cancel', jobId: cancelledJob,
      session: active.session, expectedRevision: revision() })).toMatchObject({ ok: true, data: { jobId: cancelledJob, screeningSettlement: 'settling' } });
    await active.observation.whenSettled(cancelledJob);
    expect(await active.observation.waitForScreeningSettlement()).toBe(true);
    expect(rendered).toBe(0);
    expect(await active.wire.observationControl({ operation: 'status', jobId: cancelledJob,
      session: active.session, expectedRevision: revision() })).toMatchObject({ ok: true, data: { status: 'cancelled', screeningSettlement: 'durable' } });
    releaseCapture();
    await active.observation.whenSettled(holder);
    expect(rendered).toBe(1);
    active.wire.stop(); editorProjectStore.clear(); active = await reopen();
    const recalled = await active.gui({ kind: 'batch-screening-recall', receiptId: firstReceiptId, expectedRevision: revision(), verifyResume: true });
    expect(recalled).toMatchObject({ ok: true, data: { resumeStatus: 'verified-restored-continuation-candidate',
      observationBudget: { reservedPictures: 0, acquiredPictures: 0, elapsedMs: 0, stopReason: 'ready',
        jobs: [{ jobId: cancelledJob, pictures: 0, status: 'cancelled-before-start' }] } } });
    expect(await observe(cancelledJob, firstReceiptId, [second])).toMatchObject({ ok: false });
    const nextJob = randomUUID();
    expect(await observe(nextJob, firstReceiptId, [second])).toMatchObject({ ok: true });
    await active.observation.whenSettled(nextJob);
    expect(await inspect(firstReceiptId, nextJob)).toMatchObject({ ok: true, data: { reservedPictures: 1, acquiredPictures: 1,
      stopReason: 'image-budget', jobs: [{ jobId: cancelledJob, pictures: 0, status: 'cancelled-before-start' },
        { jobId: nextJob, pictures: 1, status: 'historical-verified-bytes' }] } });
    expect(rendered).toBe(2);
  } finally { releaseClaim(); releaseCapture(); active.wire.stop(); editorProjectStore.clear(); await rm(dir, { recursive: true, force: true }); }
});

it.each(['success', 'interrupted-saved', 'interrupted-unsaved', 'interrupted-reverse', 'consecutive-unsaved'])('continues the same paid screening epoch after a verified artwork replacement without losing unaffected evidence, %s', async scenario => {
  const consecutive = scenario === 'consecutive-unsaved';
  const interrupted = scenario !== 'success' && !consecutive, reverse = scenario === 'interrupted-reverse', unsaved = scenario === 'interrupted-unsaved' || reverse || consecutive;
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-screening-artwork-epoch-'));
  const root = path.join(dir, 'grid.pandastage'), projects = new ProjectService();
  const created = await projects.create(root, { name: '原预算继续' });
  const fixture = buildProject();
  const originalAsset = fixture.assets.find(asset => asset.id === IDS.assetBg)!;
  const alternatives = [randomUUID(), randomUUID()];
  const raster = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) });
  const originalPng = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(180) });
  const assets = await Promise.all([...fixture.assets,
    ...alternatives.map((id, i) => ({ ...originalAsset, id, relativePath: 'epoch-' + i + '.png' })),
  ].map(async asset => {
    const relativePath = 'assets/' + asset.relativePath;
    const index = alternatives.findIndex(id => id === asset.id);
    const bytes = index < 0 ? originalPng : encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(100 + index) });
    await writeFile(path.join(root, relativePath), bytes);
    return { ...asset, relativePath, width: 2, height: 2, sha256: createHash('sha256').update(bytes).digest('hex') };
  }));
  await projects.save(root, ProjectSchema.parse({ ...fixture, id: created.project.id, assets }));
  let rendered = 0, releaseCapture!: () => void;
  const captureGate = new Promise<void>(resolve => { releaseCapture = resolve; });
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw Error('expected formal capture'); },
    loadFormal: async request => ({ jobId: request.jobId, acknowledged: true }),
    renderFrame: async request => { await captureGate; rendered++; return { ...request, width: 2, height: 2, pngBytes: Uint8Array.from(raster) }; },
    cancelJob: () => true,
  };
  const reopen = async () => {
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const readLive = (currentRoot: string) => currentRoot === root ? {
      ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId()!, dirty: false,
    } : null;
    const observation = createDesktopFrameObservationJobs(new ExportService(renderer, new FileSystemService(dir)), readLive, dir);
    const wire = await openWire(dir, request => {
      const result = executeDesktopAutomation(request, () => true);
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false,
        lifecycleAvailable: true, visualAvailable: true,
      };
      return result;
    }, undefined, () => true, readLive, undefined, undefined, observation);
    const stop = wire.stop;
    wire.stop = () => { stop(); observation.cancelActiveCapture(); };
    const session = { sessionId: wire.sessionId, projectId: created.project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    return { wire, observation, session, gui: (action: object) => wire.rehearsal({ name: 'rehearsal', session, action }) };
  };
  const draftsModule = await import('../../src/main/ipc/desktop-automation-rehearsal-drafts');
  const createDrafts = draftsModule.createRehearsalDraftStore;
  let rotated!: () => void, releaseRotation!: () => void;
  const rotationReached = new Promise<void>(resolve => { rotated = resolve; });
  const rotationGate = new Promise<void>(resolve => { releaseRotation = resolve; });
  const spy = vi.spyOn(draftsModule, 'createRehearsalDraftStore').mockImplementationOnce(location => {
    const store = createDrafts(location);
    const realRotate = store.rotateScreeningObservations.bind(store);
    store.rotateScreeningObservations = async (...args) => {
      const result = await realRotate(...args);
      if (interrupted && result && args[6]) { rotated(); await rotationGate; }
      return result;
    };
    return store;
  });
  let active = await reopen();
  spy.mockRestore();
  const setId = randomUUID(), firstReceiptId = randomUUID(), nextReceiptId = randomUUID();
  const ranking = { allPrepared: true, maxNewMeasurements: 4,
    geometry: { shotId: IDS.shot, layerId: IDS.layerAsset, frameIndex: 12, target: { x: 0, y: 0 }, scalePx: 100, weight: 1 } };
  const revision = () => editorProjectStore.getSnapshot()!.revision;
  const shortlist = (receiptId: string) => active.gui({ kind: 'batch-shortlist', setId, ranking,
    retainScreening: { receiptId, expectedRevision: revision() } });
  const observe = (jobId: string, receiptId: string, ids: string[], imageLimit = 3) => active.gui({
    kind: 'observe', setId, shotId: IDS.shot, jobId, expectedRevision: revision(), candidateIds: ids,
    candidateVersions: ids.map(id => ({ id, version: 1 })), samples: { kind: 'frames', frameIndexes: [12] },
    output: { width: 2, height: 2 }, screening: { receiptId, imageLimit, timeLimitMs: 60_000 },
  });
  const inspect = (receiptId: string, jobId: string) => active.gui({ kind: 'batch-screening-observation', receiptId, jobId, expectedRevision: revision() });
  const digest = createHash('sha256').update(raster).digest('hex');
  try {
    expect(await active.gui({ kind: 'start-batch', planId: setId, expectedRevision: revision(), goal: '原预算继续',
      shotIds: [IDS.shot], grid: { version: 1, labelPrefix: '画稿', axes: [
        { kind: 'artwork-source', label: '素材', shotId: IDS.shot, layerId: IDS.layerAsset,
          originalAssetId: IDS.assetBg, values: alternatives },
        { kind: 'layer-root-key', label: '位移', shotId: IDS.shot, layerId: IDS.layerAsset,
          timeMs: 500, property: 'transform.offsetX', values: [10, 20] },
      ] } })).toMatchObject({ ok: true, data: { total: 4 } });
    const page = await active.gui({ kind: 'batch-status', setId });
    if (!page.ok) throw Error(page.message);
    const rows = page.data.rows as { id: string; gridRow: { number: number; parameters: { value: string | number }[] } }[];
    const affected = rows.filter(row => row.gridRow.parameters.some(parameter => parameter.value === alternatives[0]));
    const preserved = rows.filter(row => !affected.includes(row));
    expect(await active.gui({ kind: 'batch-advance', setId, expectedRevision: revision(), candidateIds: rows.map(row => row.id) }))
      .toMatchObject({ ok: true, data: { ready: 4 } });
    expect(await shortlist(firstReceiptId)).toMatchObject({ ok: true, data: { screeningReceiptId: firstReceiptId, restartCheckpoint: 'retained' } });
    const oldJob = randomUUID(), oldIds = [affected[0]!.id, preserved[0]!.id];
    expect(await observe(oldJob, firstReceiptId, oldIds)).toMatchObject({ ok: true });
    const { createRehearsalDraftStore } = await import('../../src/main/ipc/desktop-automation-rehearsal-drafts');
    const persisted = createRehearsalDraftStore(dir);
    const pending = await persisted.readScreeningObservations(created.project.id, root, setId);
    expect(pending?.jobs).toMatchObject([{ jobId: oldJob }]);
    expect(pending?.jobs[0]?.evidence).toBeUndefined();
    // Even a matching CAS cannot rotate an unresolved paid claim.
    expect(await persisted.rotateScreeningObservations(created.project.id, root, setId, pending!,
      { baseline: '0'.repeat(64), mediaDigest: '1'.repeat(64) }, preserved.map(row => row.id))).toBe(false);
    expect(await persisted.rotateScreeningObservations(created.project.id, root, setId, undefined,
      { baseline: '0'.repeat(64), mediaDigest: '1'.repeat(64) }, preserved.map(row => row.id))).toBe(false);
    expect(await persisted.readScreeningObservations(created.project.id, root, setId)).toEqual(pending);
    releaseCapture();
    await active.observation.whenSettled(oldJob);
    const before = await inspect(firstReceiptId, oldJob);
    expect(before).toMatchObject({ ok: true, data: { reservedPictures: 2, acquiredPictures: 2, stopReason: 'ready',
      jobs: [{ jobId: oldJob, evidence: { candidates: oldIds.map(id => ({ id, version: 1, frames: [{ sha256: digest }] })) } }] } });
    if (!before.ok) throw Error(before.message);
    const initialRendered = rendered;
    expect(initialRendered).toBeGreaterThan(0);

    const newAssetId = randomUUID(), relativePath = 'assets/epoch-new.png';
    const newBytes = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(220) });
    const snapshot = editorProjectStore.getSnapshot()!;
    const updated = ProjectSchema.parse({ ...snapshot.project, updatedAt: new Date().toISOString(),
      assets: [...snapshot.project.assets, { ...assets.find(asset => asset.id === alternatives[0])!, id: newAssetId, relativePath,
        sha256: createHash('sha256').update(newBytes).digest('hex') }] });
    await writeFile(path.join(root, relativePath), newBytes);
    editorProjectStore.updateProject(updated, '登记新版本');
    if (!unsaved) await projects.save(root, updated);
    const replacing = active.gui({ kind: 'batch-replace-artwork', setId, expectedRevision: revision(),
      expectedBaseline: page.data.baselineDigest, oldAssetId: alternatives[0], newAssetId });
    if (interrupted) {
      await rotationReached;
      const saved = editorProjectStore.getSnapshot()!.project;
      editorProjectStore.updateProject(ProjectSchema.parse({ ...saved, name: '后续编辑不得回滚', updatedAt: new Date().toISOString() }), '后续编辑');
      releaseRotation();
    }
    const replacement = await replacing;
    if (interrupted) {
      expect(replacement).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
      expect(editorProjectStore.getSnapshot()!.project.name).toBe('后续编辑不得回滚');
    } else expect(replacement, JSON.stringify(replacement)).toMatchObject({ ok: true, data: {
      status: 'batch-artwork-replaced', preservedIds: preserved.map(row => row.id),
      invalidatedRows: affected.map(row => expect.objectContaining({ id: row.id, status: 'released' })),
    } });
    if (consecutive) {
      if (!replacement.ok) throw Error(replacement.message);
      const nextId = randomUUID(), nextPath = 'assets/epoch-third.png';
      const nextBytes = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(230) });
      await writeFile(path.join(root, nextPath), nextBytes);
      const second = ProjectSchema.parse({ ...updated, updatedAt: new Date().toISOString(), assets: [
        ...updated.assets, { ...assets.find(asset => asset.id === alternatives[0])!, id: nextId,
          relativePath: nextPath, sha256: createHash('sha256').update(nextBytes).digest('hex') },
      ] });
      editorProjectStore.updateProject(second, '未保存时登记第三版');
      // A bounded handoff may refuse a second rotation while the actually
      // saved source is still the earlier endpoint. Never lose that endpoint.
      const secondReplacement = await active.gui({ kind: 'batch-replace-artwork', setId,
        expectedRevision: revision(), expectedBaseline: replacement.data.baselineDigest,
        oldAssetId: newAssetId, newAssetId: nextId });
      expect(secondReplacement).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    }
    // No new shortlist/checkpoint may be created before close/reopen.
    active.wire.stop(); editorProjectStore.clear();
    let reverseReached!: () => void, releaseReverse!: () => void;
    const reverseReady = new Promise<void>(resolve => { reverseReached = resolve; });
    const reverseGate = new Promise<void>(resolve => { releaseReverse = resolve; });
    const reverseSpy = reverse ? vi.spyOn(draftsModule, 'createRehearsalDraftStore').mockImplementationOnce(location => {
      const store = createDrafts(location);
      const realRecover = store.recoverPrecedingScreeningEpoch.bind(store);
      store.recoverPrecedingScreeningEpoch = async (...args) => {
        const result = await realRecover(...args);
        if (result) { reverseReached(); await reverseGate; }
        return result;
      };
      return store;
    }) : undefined;
    active = await reopen(); reverseSpy?.mockRestore();
    const recalling = active.gui({ kind: 'batch-screening-recall', receiptId: firstReceiptId, expectedRevision: revision(), verifyResume: true });
    if (reverse) {
      // The predecessor CAS itself completed, but the editor now explicitly
      // saves the other exact source before Main's final revalidation.
      await reverseReady;
      try {
        editorProjectStore.updateProject(updated, '重新选择新版本工程');
        await projects.save(root, updated);
      } finally { releaseReverse(); }
    }
    let epoch = await recalling;
    if (reverse) {
      expect(epoch).toMatchObject({ ok: true, data: { candidateAvailability: 'not-verified' } });
      expect(editorProjectStore.getSnapshot()!.project).toEqual(updated);
      active.wire.stop(); editorProjectStore.clear(); active = await reopen();
      epoch = await active.gui({ kind: 'batch-screening-recall', receiptId: firstReceiptId, expectedRevision: revision(), verifyResume: true });
    } else if (unsaved) {
      // Explicit discard of the unsaved successor reopens the exact old
      // source, not an attempted mutation of the later editor project.
      expect(epoch, JSON.stringify(epoch)).toMatchObject({ ok: true, data: {
        resumeStatus: 'verified-restored-continuation-candidate',
        observationBudget: { reservedPictures: 2, acquiredPictures: 2, imageLimit: 3, jobs: before.data.jobs },
      } });
      if (!epoch.ok) throw Error(epoch.message);
      expect((epoch.data.observationBudget as { invalidatedCandidateIds?: string[] }).invalidatedCandidateIds ?? []).toEqual([]);
      expect(rendered).toBe(initialRendered);
      editorProjectStore.updateProject(updated, '显式重新登记原替换版本');
      const retried = await active.gui({ kind: 'batch-replace-artwork', setId, expectedRevision: revision(),
        expectedBaseline: page.data.baselineDigest, oldAssetId: alternatives[0], newAssetId });
      expect(retried).toMatchObject({ ok: true, data: { status: 'batch-artwork-replaced' } });
      await projects.save(root, updated);
      active.wire.stop(); editorProjectStore.clear(); active = await reopen();
      epoch = await active.gui({ kind: 'batch-screening-recall', receiptId: firstReceiptId, expectedRevision: revision(), verifyResume: true });
    }
    expect(epoch, JSON.stringify(epoch)).toMatchObject({ ok: true, data: {
      resumeStatus: 'verified-restored-continuation-candidate', requiresFreshReceipt: true,
      observationBudget: { reservedPictures: 2, acquiredPictures: 2, imageLimit: 3, invalidatedCandidateIds: [affected[0]!.id], jobs: before.data.jobs },
    } });
    const restored = await active.gui({ kind: 'batch-status', setId });
    if (!restored.ok) throw Error(restored.message);
    const rebuilt = await active.gui({ kind: 'batch-rebuild', setId, expectedRevision: revision(),
      expectedBaseline: restored.data.baselineDigest, number: affected[0]!.gridRow.number });
    expect(rebuilt, JSON.stringify(rebuilt)).toMatchObject({ ok: true, data: { ready: 3, rows: [{ status: 'ready',
      gridRow: { number: affected[0]!.gridRow.number } }] } });
    if (!rebuilt.ok) throw Error(rebuilt.message);
    const newId = (rebuilt.data.rows as { id: string }[])[0]!.id;
    expect(oldIds).not.toContain(newId);
    await projects.save(root, editorProjectStore.getSnapshot()!.project);
    expect(await shortlist(nextReceiptId)).toMatchObject({ ok: true, data: {
      screeningReceiptId: nextReceiptId, restartCheckpoint: 'retained',
      ranking: { measurement: { newMeasurements: 1, reusedMeasurements: 2 } },
    } });
    active.wire.stop(); editorProjectStore.clear(); active = await reopen();
    const recalled = await active.gui({ kind: 'batch-screening-recall', receiptId: nextReceiptId, expectedRevision: revision(), verifyResume: true });
    expect(recalled, JSON.stringify(recalled)).toMatchObject({ ok: true, data: {
      resumeStatus: 'verified-restored-continuation-candidate',
      observationBudget: { reservedPictures: 2, acquiredPictures: 2, imageLimit: 3, stopReason: 'ready',
        invalidatedCandidateIds: [affected[0]!.id], jobs: before.data.jobs },
    } });
    expect(rendered).toBe(initialRendered);
    expect(await observe(randomUUID(), nextReceiptId, [preserved[0]!.id])).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(await observe(randomUUID(), nextReceiptId, [newId], 4)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(rendered).toBe(initialRendered);
    const newJob = randomUUID();
    expect(await observe(newJob, nextReceiptId, [newId])).toMatchObject({ ok: true });
    await active.observation.whenSettled(newJob);
    expect(await inspect(nextReceiptId, newJob)).toMatchObject({ ok: true, data: {
      reservedPictures: 3, acquiredPictures: 3, stopReason: 'image-budget', invalidatedCandidateIds: [affected[0]!.id],
      jobs: [...before.data.jobs as object[], { jobId: newJob, evidence: { candidates: [{ id: newId, version: 1, frames: [{ sha256: digest }] }] } }],
    } });
    expect(rendered).toBe(initialRendered + 1);
  } finally { releaseCapture(); releaseRotation(); active.wire.stop(); editorProjectStore.clear(); await rm(dir, { recursive: true, force: true }); }
});

it('pins grid registration to actual dependency bytes and refuses same-number rebuild after external replacement', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-grid-media-'));
  const root = path.join(dir, 'grid.pandastage'), projects = new ProjectService();
  const created = await projects.create(root, { name: '排练素材核对' });
  const fixture = buildProject();
  const png = await readFile('tests/fixtures/assets/熊猫 图片.png');
  const assets = await Promise.all(fixture.assets.map(async asset => {
    const relativePath = 'assets/' + asset.relativePath;
    await writeFile(path.join(root, relativePath), png);
    return { ...asset, relativePath,
      sha256: asset.id === IDS.assetBg ? undefined : createHash('sha256').update(png).digest('hex') };
  }));
  await projects.save(root, ProjectSchema.parse({ ...fixture, id: created.project.id, assets }));
  editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
  const initial = editorProjectStore.getSnapshot()!, instanceId = editorProjectStore.getProjectInstanceId()!;
  let lateReceipt: string | undefined, lateDispatches = 0, releaseLate: (() => void) | undefined;
  let delayGridProbe: ((request: DesktopAutomationRendererRequest) => Promise<DesktopAutomationResult>) | undefined;
  let delayGridMutation: typeof delayGridProbe;
  let delayGridShortlist: typeof delayGridProbe;
  const wire = await openWire(dir, request => {
    if (delayGridProbe && request.command.name === 'rehearsal' && request.command.action.kind === 'batch-status') {
      const delayed = delayGridProbe; delayGridProbe = undefined; return delayed(request);
    }
    if (delayGridMutation && request.command.name === 'rehearsal' && request.command.action.kind === 'batch-advance') {
      const delayed = delayGridMutation; delayGridMutation = undefined; return delayed(request);
    }
    if (delayGridShortlist && request.command.name === 'rehearsal' && request.command.action.kind === 'batch-shortlist') {
      const delayed = delayGridShortlist; delayGridShortlist = undefined; return delayed(request);
    }
    const result = executeDesktopAutomation(request, () => false);
    if (request.command.name === 'rehearsal' && request.command.action.kind === 'batch-shortlist' &&
        request.command.action.retainScreening?.receiptId === lateReceipt && lateReceipt) {
      lateDispatches++;
      return new Promise<DesktopAutomationResult>(resolve => { releaseLate = () => resolve(result); });
    }
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false,
      navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    return result;
  }, undefined, () => true, currentRoot => currentRoot === root ? {
    ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId()!, dirty: false,
  } : null);
  const client = startClient(wire.file);
  const session = { sessionId: wire.sessionId, projectId: initial.project.id, instanceId };
  const gui = (action: object) => wire.rehearsal({ name: 'rehearsal', session, action });
  const setId = randomUUID();
  try {
    expect((await client.send({ name: 'bind', projectId: initial.project.id, instanceId })).result.ok).toBe(true);
    const start = { kind: 'start-batch', planId: setId, expectedRevision: initial.revision, goal: '实际素材版本', shotIds: [IDS.shot],
      grid: { version: 1, labelPrefix: '网格位移', axes: [{ kind: 'layer-root-key', label: '横向', shotId: IDS.shot,
        layerId: IDS.layerAsset, timeMs: 500, property: 'transform.offsetX', values: [10, 20] }] } };
    const autoId = randomUUID();
    expect(await gui({ ...start, planId: autoId, autoAdvance: true })).toMatchObject({ ok: true, data: {
      autoStatus: 'running', mediaEvidenceScope: 'registration-only',
    } });
    await vi.waitFor(async () => expect(await gui({ kind: 'batch-status', setId: autoId })).toMatchObject({ ok: true, data: {
      autoStatus: 'completed', ready: 2, mediaEvidenceScope: 'registration-only',
    } }));
    const autoPage = await gui({ kind: 'batch-status', setId: autoId });
    if (!autoPage.ok) throw Error(autoPage.message);
    const autoRow = (autoPage.data.rows as { id: string }[])[0]!;
    const autoFile = path.join(root, assets.find(asset => asset.id === IDS.assetBg)!.relativePath);
    await writeFile(autoFile, encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(14, 80, 255, 255) }));
    expect(await gui({ kind: 'preview', setId: autoId, candidateId: autoRow.id, shotId: IDS.shot }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    await writeFile(autoFile, png);
    expect(await gui({ kind: 'release', setId: autoId })).toMatchObject({ ok: true });
    // Simulate a resident renderer plan whose original Main proof was
    // evicted. Never silently reconstruct its file identity on advance.
    const orphanId = randomUUID();
    const orphan = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId: session.sessionId, deadlineMs: Date.now() + 5000,
      appVersion: 'test', command: { name: 'rehearsal', session, action: { ...start, planId: orphanId } },
    }), () => false);
    expect(orphan).toMatchObject({ ok: true, data: { registration: 'new' } });
    const orphanPage = await gui({ kind: 'batch-status', setId: orphanId });
    if (!orphanPage.ok) throw Error(orphanPage.message);
    const orphanRow = (orphanPage.data.rows as { id: string }[])[0]!;
    expect(await gui({ kind: 'preview', setId: orphanId, candidateId: orphanRow.id, shotId: IDS.shot }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(await gui({ kind: 'batch-advance', setId: orphanId, expectedRevision: initial.revision, candidateIds: [orphanRow.id] }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(await gui({ kind: 'batch-status', setId: orphanId })).toMatchObject({ ok: true, data: {
      rows: [expect.objectContaining({ status: 'pending', attempts: 0 }), expect.anything()],
    } });
    // Lose the requester while its read-only probe is in flight. Its grid
    // lock must settle even without an editor response or a live socket.
    let probeSeen!: () => void;
    const observedProbe = new Promise<void>(resolve => { probeSeen = resolve; });
    let resumeProbe!: () => void;
    delayGridProbe = request => new Promise(resolve => {
      resumeProbe = () => resolve(executeDesktopAutomation(request, () => false));
      probeSeen();
    });
    const { port, credential } = JSON.parse(await readFile(wire.file, 'utf8'));
    const disconnected = createConnection({ host: '127.0.0.1', port });
    try {
      disconnected.write(JSON.stringify({ protocol: DESKTOP_AUTOMATION_PROTOCOL, credential, stream: { id: randomUUID() },
        command: { name: 'rehearsal', session, action: { kind: 'batch-advance', setId: orphanId,
          expectedRevision: initial.revision, candidateIds: [orphanRow.id] } } }) + '\n');
      await observedProbe;
      disconnected.destroy();
      await vi.waitFor(async () => expect(await gui({ kind: 'batch-advance', setId: orphanId,
        expectedRevision: initial.revision, candidateIds: [orphanRow.id] })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' }));
      resumeProbe();
    } finally { disconnected.destroy(); }
    expect(await gui({ kind: 'release', setId: orphanId })).toMatchObject({ ok: true });
    const started = (await client.send({ name: 'rehearsal', session, action: start })).result;
    expect(started, JSON.stringify(started)).toMatchObject({ ok: true, data: { setId } });
    const page = await gui({ kind: 'batch-status', setId });
    if (!page.ok) throw Error(page.message);
    const first = (page.data.rows as { id: string }[])[0]!;
    let mutationSeen!: () => void;
    const observedMutation = new Promise<void>(resolve => { mutationSeen = resolve; });
    let resumeMutation!: () => void;
    delayGridMutation = request => new Promise(resolve => {
      resumeMutation = () => resolve(executeDesktopAutomation(request, () => false));
      mutationSeen();
    });
    const mutationSocket = createConnection({ host: '127.0.0.1', port });
    const advance = { kind: 'batch-advance', setId, expectedRevision: initial.revision, candidateIds: [first.id] };
    try {
      mutationSocket.write(JSON.stringify({ protocol: DESKTOP_AUTOMATION_PROTOCOL, credential, stream: { id: randomUUID() },
        command: { name: 'rehearsal', session, action: advance } }) + '\n');
      await observedMutation;
      mutationSocket.destroy();
      // A disconnected mutation still owns the original prepare until its
      // collected receipt arrives. A competing advance cannot begin.
      expect(await gui(advance)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
      resumeMutation();
      await vi.waitFor(async () => expect(await gui({ kind: 'batch-status', setId })).toMatchObject({ ok: true, data: {
        rows: [expect.objectContaining({ id: first.id, status: 'ready', attempts: 1 }), expect.anything()],
      } }));
    } finally { mutationSocket.destroy(); }

    expect(await gui({ kind: 'release', setId, candidateId: first.id })).toMatchObject({ ok: true });
    const rebuild = { kind: 'batch-rebuild', setId, expectedRevision: initial.revision,
      expectedBaseline: page.data.baselineDigest, number: 1 };
    const file = path.join(root, assets.find(asset => asset.id === IDS.assetBg)!.relativePath);
    expect(initial.project.assets.find(asset => asset.id === IDS.assetBg)?.sha256).toBeUndefined();
    const alternate = encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(17, 99, 233, 255) });
    await writeFile(file, alternate);
    const second = (page.data.rows as { id: string }[])[1]!;
    expect(await gui({ kind: 'batch-advance', setId, expectedRevision: initial.revision, candidateIds: [second.id] }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT', message: expect.stringContaining(IDS.assetBg) });
    expect(await gui({ kind: 'batch-status', setId })).toMatchObject({ ok: true, data: {
      mediaEvidenceScope: 'registration-only', rows: [expect.anything(), { id: second.id, status: 'pending', attempts: 0 }],
    } });
    // Registration may be retried, but it must not re-pin the current bytes.
    expect(await gui(rebuild)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT', message: expect.stringContaining(IDS.assetBg) });
    expect(await gui(start)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(started).toMatchObject({ data: { mediaEvidence: 'actual-file-digests' } });
    expect(page).toMatchObject({ data: { mediaEvidence: 'actual-file-digests' } });
    expect(await gui({ kind: 'batch-status', setId })).toMatchObject({ ok: true, data: { rows: [{ id: first.id, status: 'released' }, expect.anything()] } });
    await rm(file);
    expect(await gui(rebuild)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT', message: expect.stringContaining(IDS.assetBg) });
    await writeFile(file, png);
    expect(await gui({ kind: 'batch-advance', setId, expectedRevision: initial.revision, candidateIds: [second.id] }))
      .toMatchObject({ ok: true, data: { mediaEvidenceScope: 'checked-for-this-request', rows: [{ id: second.id, status: 'ready' }] } });
    expect(await gui(rebuild)).toMatchObject({ ok: true, data: { mediaEvidence: 'actual-file-digests', rows: [
      expect.objectContaining({ status: 'ready', id: expect.not.stringContaining(first.id), gridRow: expect.objectContaining({ number: 1 }) }),
    ] } });
    const receiptId = randomUUID();
    const selection = { kind: 'batch-shortlist', setId, ranking: { allPrepared: true, maxNewMeasurements: 1,
      geometry: { shotId: IDS.shot, layerId: IDS.layerAsset, frameIndex: 12, target: { x: 0, y: 0 }, scalePx: 100, weight: 1 } },
      retainScreening: { receiptId, expectedRevision: initial.revision } };
    const retained = await gui(selection);
    expect(retained, JSON.stringify(retained)).toMatchObject({ ok: true, data: {
      screeningReceiptId: receiptId, ranking: { measurement: { newMeasurements: 1, status: 'paused-budget' } },
    } });
    const recalled = await gui({ kind: 'batch-screening-recall', receiptId, expectedRevision: initial.revision });
    expect(recalled).toMatchObject({ ok: true, data: { status: 'screening-recalled',
      candidateAvailability: 'not-verified', resumeStatus: 'requires-live-plan-and-evidence-revalidation',
      receipt: { receiptId, setId, measurement: { newMeasurements: 1, status: 'paused-budget' },
        rows: expect.arrayContaining([expect.objectContaining({ status: 'scored' })]) } } });
    const verify = { kind: 'batch-screening-recall', receiptId, expectedRevision: initial.revision, verifyResume: true };
    let screeningProbeSeen!: () => void, finishProbe!: () => void;
    const observedScreeningProbe = new Promise<void>(resolve => { screeningProbeSeen = resolve; });
    delayGridShortlist = request => new Promise(resolve => {
      finishProbe = () => resolve(executeDesktopAutomation(request, () => false));
      screeningProbeSeen();
    });
    const verification = gui(verify);
    await observedScreeningProbe;
    try {
      expect(await gui({ kind: 'batch-shortlist', setId, ranking: { ...selection.ranking, maxNewMeasurements: 0 } }))
        .toMatchObject({ ok: false, code: 'UNAVAILABLE' });
      expect(await gui({ kind: 'release', setId, candidateId: second.id }))
        .toMatchObject({ ok: false, code: 'UNAVAILABLE' });
      expect(await gui(rebuild)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    } finally { finishProbe(); }
    expect(await verification)
      .toMatchObject({ ok: true, data: { resumeStatus: 'verified-live-continuation-candidate',
        candidateAvailability: 'verified-current-grid', newMeasurements: 0, requiresFreshReceipt: true, dispatchAuthorized: false,
        remainingIds: expect.arrayContaining([expect.any(String)]) } });
    // An ordinary shortlist can change the cache. A disconnected caller
    // does not release its lock while the renderer still owns the request.
    let ordinarySeen!: () => void, finishOrdinary!: () => void;
    const observedOrdinary = new Promise<void>(resolve => { ordinarySeen = resolve; });
    delayGridShortlist = request => new Promise(resolve => {
      finishOrdinary = () => resolve(executeDesktopAutomation(request, () => false));
      ordinarySeen();
    });
    const disconnectedShortlist = createConnection({ host: '127.0.0.1', port });
    try {
      disconnectedShortlist.write(JSON.stringify({ protocol: DESKTOP_AUTOMATION_PROTOCOL, credential, stream: { id: randomUUID() },
        command: { name: 'rehearsal', session, action: { kind: 'batch-shortlist', setId,
          ranking: { ...selection.ranking, maxNewMeasurements: 0 } } } }) + '\n');
      await observedOrdinary;
      disconnectedShortlist.destroy();
      expect(await gui(verify)).toMatchObject({ ok: true, data: {
        resumeStatus: 'requires-live-plan-and-evidence-revalidation' } });
      expect(await gui({ kind: 'release', setId, candidateId: second.id })).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
      finishOrdinary();
      await vi.waitFor(async () => expect(await gui(verify)).toMatchObject({ ok: true, data: {
        resumeStatus: 'verified-live-continuation-candidate' } }));
    } finally { disconnectedShortlist.destroy(); }
    await writeFile(file, alternate);
    expect(await gui({ kind: 'batch-screening-recall', receiptId, expectedRevision: initial.revision, verifyResume: true }))
      .toMatchObject({ ok: true, data: { resumeStatus: 'requires-live-plan-and-evidence-revalidation' } });
    await writeFile(file, png);
    expect(await gui(selection)).toEqual(recalled);
    expect(await gui({ kind: 'batch-screening-recall', receiptId, expectedRevision: initial.revision, weights: { geometry: 2 } }))
      .toMatchObject({ ok: true, data: { newMeasurements: 0, historicalRescore: [expect.objectContaining({ geometry: expect.objectContaining({ status: 'checked' }) })] } });

    expect(await gui({ ...selection, ranking: { ...selection.ranking, maxNewMeasurements: 2 } })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    const { createRehearsalDraftStore } = await import('../../src/main/ipc/desktop-automation-rehearsal-drafts');
    const reopened = createRehearsalDraftStore(dir);
    const persisted = await reopened.readScreening(initial.project.id, root, receiptId);
    if (!recalled.ok) throw Error(recalled.message);
    expect(persisted).toMatchObject(recalled.data.receipt);
    expect(persisted).toHaveProperty('checkpoint.rows');
    expect(recalled.data.receipt).not.toHaveProperty('checkpoint');
    expect(recalled.data.receipt).not.toHaveProperty('checkpointSession');
    // A separate explicitly authorized new receipt advances only the remaining
    // live measurement; the historical receipt cannot be rebound afterwards.
    expect(await gui({ ...selection, retainScreening: { ...selection.retainScreening, receiptId: randomUUID() } }))
      .toMatchObject({ ok: true, data: { ranking: { measurement: {
        newMeasurements: 1, reusedMeasurements: 1, status: 'eligible-complete',
      } } } });
    expect(await gui({ kind: 'batch-screening-recall', receiptId, expectedRevision: initial.revision, verifyResume: true }))
      .toMatchObject({ ok: true, data: { resumeStatus: 'requires-live-plan-and-evidence-revalidation' } });
    if (!recalled.ok) throw Error(recalled.message);
    const requestDigest = (recalled.data.receipt as { requestDigest: string }).requestDigest;
    // A different measured checkpoint stays eligible for explicit compaction;
    // archiving it preserves its original non-authorizing historical receipt.
    expect(await gui({ kind: 'batch-screening-list', shotId: IDS.shot, expectedRevision: initial.revision }))
      .toMatchObject({ ok: true, data: { rows: [{ setId, compactable: [{ receiptId, requestDigest }] }] } });
    expect(await gui({ kind: 'batch-screening-discard', receiptId, expectedRevision: initial.revision, requestDigest, archiveOnly: true }))
      .toMatchObject({ ok: true, data: { status: 'screening-archived', receiptId } });
    expect(await gui({ kind: 'batch-screening-recall', receiptId, expectedRevision: initial.revision, verifyResume: true }))
      .toMatchObject({ ok: true, data: { candidateAvailability: 'not-verified', receipt: { receiptId, requestDigest } } });
    expect(await gui({ kind: 'batch-screening-discard', receiptId, expectedRevision: initial.revision, requestDigest: '0'.repeat(64) }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(await gui({ kind: 'batch-screening-discard', receiptId, expectedRevision: initial.revision, requestDigest }))
      .toMatchObject({ ok: true, data: { status: 'screening-discarded' } });
    expect(await gui({ kind: 'batch-screening-recall', receiptId, expectedRevision: initial.revision }))
      .toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await gui(selection)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    // A late result after the formal deadline cannot authorize another dispatch.
    lateReceipt = randomUUID();
    const lateSelection = { ...selection, retainScreening: { ...selection.retainScreening, receiptId: lateReceipt } };
    const timer = globalThis.setTimeout;
    const shortened = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((...[fn, ms, ...args]: Parameters<typeof setTimeout>) =>
      timer(fn, ms === 20_000 ? 100 : ms, ...args)) as typeof setTimeout);
    try {
      expect(await gui(lateSelection)).toMatchObject({ ok: false, code: 'TIMEOUT', outcomeUnknown: true });
    } finally { shortened.mockRestore(); }
    expect(lateDispatches).toBe(1);
    expect(await reopened.readScreening(initial.project.id, root, lateReceipt)).toMatchObject({ status: 'outcome-unknown' });
    releaseLate!();
    expect(await gui(lateSelection)).toMatchObject({ ok: false, outcomeUnknown: true });
    expect(await gui({ kind: 'batch-screening-recall', receiptId: lateReceipt, expectedRevision: initial.revision }))
      .toMatchObject({ ok: false, outcomeUnknown: true });
    expect(lateDispatches).toBe(1);
    // An initially missing file is not retroactively pinned by its return.
    const unknownSet = randomUUID();
    await rm(file);
    const unknown = await gui({ ...start, planId: unknownSet });
    expect(unknown).toMatchObject({ ok: true, data: { mediaEvidence: 'unverified-media',
      mediaIssues: [{ assetId: IDS.assetBg, health: 'missing' }] } });
    const unknownPage = await gui({ kind: 'batch-status', setId: unknownSet });
    if (!unknownPage.ok) throw Error(unknownPage.message);
    const unknownRow = (unknownPage.data.rows as { id: string }[])[0]!;
    expect(await gui({ kind: 'batch-advance', setId: unknownSet, expectedRevision: initial.revision, candidateIds: [unknownRow.id] })).toMatchObject({ ok: true });
    expect(await gui({ kind: 'release', setId: unknownSet, candidateId: unknownRow.id })).toMatchObject({ ok: true });
    await writeFile(file, png);
    expect(await gui({ ...rebuild, setId: unknownSet, expectedBaseline: unknownPage.data.baselineDigest }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT', message: expect.stringContaining(IDS.assetBg) });
    expect(await gui({ kind: 'release', setId: unknownSet })).toMatchObject({ ok: true });
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally {
    await gui({ kind: 'release', setId });
    client.stop(); wire.stop(); editorProjectStore.clear(); await rm(dir, { recursive: true, force: true });
  }
}, 30000);

it('checks a selected approved saved scene before audible style comparison and rechecks withdrawal before adoption', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-style-comparison-'));
  const projects = new ProjectService(), sourceRoot = path.join(dir, 'old.pandastage'), root = path.join(dir, 'new.pandastage');
  const old = await projects.create(sourceRoot, { name: '旧戏' }), created = await projects.create(root, { name: '新戏' });
  const image = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>';
  const sha256 = createHash('sha256').update(image).digest('hex');
  const fixture = graphicFaceProject(), actor = fixture.characters[0]!;
  if (actor.mode !== 'single-image') throw Error('Expected single-image fixture');
  const actionId = randomUUID(), stepId = randomUUID();
  const sourceModel = ProjectSchema.parse({ ...fixture, id: old.project.id,
    characters: [{ ...actor, actions: [{ id: actionId, name: '指门', animationId: FACE_GRAPHIC_ID, placement: { offsetX: 0, offsetY: 0, scale: 1 } }] }, ...fixture.characters.slice(1)],
    assets: fixture.assets.map(asset => ({ ...asset, relativePath: 'assets/' + path.basename(asset.relativePath), sha256 })),
    animations: fixture.animations.map(animation => 'kind' in animation && animation.kind === 'fla-graphic'
      ? { ...animation, frames: animation.frames.map(frame => ({ ...frame, sha256 })) } : animation) });
  const recipe = saveActionRecipe(sourceModel, { name: '原戏动作', steps: [{ id: stepId, kind: 'action', offsetMs: 0, durationMs: 500 }] });
  const originalScene = applyActionRecipe(recipe, recipe.actionRecipes![0]!.id,
    { shotId: IDS.shot, layerId: IDS.layerChar, startMs: 0 }, { [stepId]: actionId });
  const event = originalScene.shots[0]!.timelineEvents.find(row => row.type === 'character-action')!;
  await projects.save(sourceRoot, originalScene);
  for (const asset of originalScene.assets) await writeFile(path.join(sourceRoot, asset.relativePath), image);
  const oldBytes = await readFile(path.join(sourceRoot, 'project.json'));
  const { frameTimeMs } = await import('../../src/domain/timeline/frame-grid');
  const bone = buildBoneFixture();
  const [eye, head] = bone.partIds;
  if (!eye || !head) throw Error('fixture parts missing');
  const base = ProjectSchema.parse({ ...bone.project, shots: bone.project.shots.map(shot => ({ ...shot, camera: { mode: 'static', keys: [] },
    layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x: 1300, y: 450, source: { kind: 'asset', assetId: IDS.assetChar } } : layer),
  })) }), shot = base.shots[0]!, voiceId = randomUUID(), clipId = randomUUID(), lineId = randomUUID(), voiceAssetId = randomUUID(), assetId = randomUUID();
  const assets = await Promise.all(base.assets.map(async asset => {
    if (asset.kind !== 'image') throw Error('expected fixture image');
    const png = encodeRgbaPng({ width: asset.width, height: asset.height, data: new Uint8Array(asset.width * asset.height * 4).fill(255) });
    const relativePath = 'assets/' + asset.relativePath;
    await writeFile(path.join(root, relativePath), png);
    return { ...asset, relativePath, sha256: createHash('sha256').update(png).digest('hex') };
  }));
  const wave = Buffer.alloc(44 + 16000);
  wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(16000, 28); wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34); wave.write('data', 36); wave.writeUInt32LE(16000, 40); wave.writeInt16LE(1234, 44);
  const voiceFile = path.join(root, 'assets/voice.wav'), reactionFile = path.join(root, 'assets/reaction.wav');
  await writeFile(voiceFile, wave); await writeFile(reactionFile, wave);
  const sequenceId = randomUUID(), occurrenceId = randomUUID();
  const project = ProjectSchema.parse({ ...base, id: created.project.id,
    editorialSequences: [{ id: sequenceId, name: '局部风格', occurrences: [
      { id: occurrenceId, shotId: shot.id, sourceInMs: 0, sourceOutMs: 1600 },
    ] }],
    directorStyles: [{ id: 'author', name: '克制', pace: 1, spacing: 1, cameraZoom: 1, reactionMs: 150, intensity: 0.6, tailMs: 200, composition: 'wide' }],
    assets: [...assets, { id: voiceAssetId, kind: 'audio', name: '固定原声', relativePath: 'assets/voice.wav',
      mimeType: 'audio/wav', durationMs: 1000, sha256: createHash('sha256').update(wave).digest('hex') },
      { id: assetId, kind: 'audio', name: '独立反应测试', relativePath: 'assets/reaction.wav',
      mimeType: 'audio/wav', durationMs: 1000, sha256: createHash('sha256').update(wave).digest('hex') }],
    shots: [{ ...shot, dialogues: [{ id: lineId, speakerLayerId: IDS.layerChar, characterId: IDS.character, voiceProfileId: IDS.voiceProfile,
      subtitleStyleId: IDS.subtitle, text: '你先吃', startMs: 0, endMs: 1000, audioClipId: voiceId }],
      audioClips: [{ id: voiceId, assetId: voiceAssetId, name: '对白', role: 'dialogue', startMs: 0, endMs: 800, offsetMs: 0, volume: 1 },
        { id: clipId, assetId, name: '咽口水', role: 'sfx', startMs: 1200, endMs: 1300, offsetMs: 0, volume: 1 }] }],
  });
  await projects.save(root, project);
  editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
  const before = editorProjectStore.getSnapshot()!, instanceId = editorProjectStore.getProjectInstanceId()!;
  const series = createDesktopAutomationSeries({ userData: path.join(dir, 'series-app') });
  type Spec = DesktopSeriesCommand extends infer C ? C extends DesktopSeriesCommand ? Omit<C, 'name' | 'seriesId'> : never : never;
  const data = async (command: Spec) => {
    const result = await series({ name: 'series.continuity', seriesId: 'series', ...command });
    if (!result.ok) throw Error(result.message);
    return result.data;
  };
  const selection = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: event.id, startMs: 100, endMs: 300 };
  await data({ action: 'link-episode', episode: { episodeId: 'old', projectRoot: sourceRoot, projectId: old.project.id, productionOrder: 1, label: '旧戏', story: { start: 0, end: 1000 } } });
  await data({ action: 'link-episode', episode: { episodeId: 'new', projectRoot: root, projectId: project.id, productionOrder: 2, label: '新戏', story: { start: 1000, end: 2000 } } });
  await data({ action: 'save-resource', resource: { id: 'approved-scene', episodeId: 'old', resourceId: actionId, kind: 'character-action',
    status: 'unused-candidate', recordedBy: 'Editor', suitability: '礼让', selection } });
  const proof = await data({ action: 'review-performance', resourceRecordId: 'approved-scene' });
  await data({ action: 'approve-resource', resourceRecordId: 'approved-scene',
    expectedDefinitionHash: String(proof.definitionHash), expectedPerformanceHash: String(proof.performanceHash),
    expectedSceneContextHash: String(proof.sceneContextHash),
    approval: { scope: { kind: 'series' }, director: 'Director', note: '不要突然特写', performance: { ...selection,
      reasonAuthor: 'Director', conditions: '原声', purpose: '礼让', usage: 'example' } } });
  const found = await data({ action: 'search-performances', episodeId: 'new', terms: ['礼让'] });
  const occurrence = (found.rows as SeriesPerformanceSearchRow[])[0]?.source?.context?.occurrence;
  expect(occurrence).toBeDefined();
  const comparison = { selection: { seriesId: 'series', resourceRecordId: 'approved-scene', ...selection }, token: occurrence!.token,
    relationship: 'avoid-repeat', note: '保持机位，不重复原动作' };
  let preview: typeof project | undefined;
  const reviewStore = createDirectorReviewStore(dir);
  let failRevisionSave = true;
  const directorReviews = { ...reviewStore, async save(...args: Parameters<typeof reviewStore.save>) {
    if (args[2].styleRevisionScope && failRevisionSave) {
      failRevisionSave = false;
      throw Error('Test pending style receipt settlement');
    }
    return reviewStore.save(...args);
  } };
  const wire = await openWire(dir, request => {
    const result = executeDesktopAutomation(request, candidate => { preview = candidate; return true; });
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    return result;
  }, undefined, () => true, target => target === root ? {
    ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId()!, dirty: false,
  } : null, series, directorReviews);
  const gui = (action: object) => wire.rehearsal({ name: 'rehearsal', session: { sessionId: wire.sessionId, projectId: project.id, instanceId }, action });
  const start = { kind: 'style-sound-start', expectedRevision: before.revision, shotId: shot.id, clipId, dialogueId: lineId,
    segment: { startMs: 800, endMs: 1600 }, inheritedStyleId: 'author', inheritedReactionMs: 150, exceptionDelayMs: 500, comparison };
  try {
    const gazeStart = { kind: 'style-gaze-start', expectedRevision: before.revision, shotId: shot.id,
      layerId: bone.layerId, targetLayerId: IDS.layerAsset, originPartId: head, headPartIds: [head], eyePartIds: [eye],
      cueFrame: 3, segment: { startMs: 0, endMs: frameTimeMs(28) }, holdFrames: 5, headTravel: 5, eyeTravel: 10,
      inheritedStyleId: 'author', inheritedReactionMs: 150, exceptionDelayMs: 500, comparison };
    const { kind: _soundKind, expectedRevision: _soundRevision, comparison: _soundReference, ...sceneSound } = start;
    const { kind: _gazeKind, expectedRevision: _gazeRevision, ...sceneGaze } = gazeStart;
    void _soundKind; void _soundRevision; void _soundReference; void _gazeKind; void _gazeRevision;
    const sceneStart = { kind: 'style-scene-start', expectedRevision: before.revision, shotId: shot.id,
      sound: { ...sceneSound, segment: { startMs: 0, endMs: 1600 } },
      gaze: { ...sceneGaze, segment: { startMs: 0, endMs: 1600 } } };
    expect(await gui({ ...sceneStart, gaze: { ...sceneStart.gaze, comparison: { ...comparison, token: '0'.repeat(64) } } }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(await gui({ ...sceneStart, sound: { ...sceneStart.sound, comparison: { ...comparison, token: '0'.repeat(64) } } }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    const gazeMotion = (candidate: typeof project) => candidate.shots[0]!.layers.find(row => row.id === bone.layerId)?.shotMotion;
    const clipTime = (candidate: typeof project) => candidate.shots[0]!.audioClips.find(row => row.id === clipId)?.startMs;
    async function reviewedScene(action: object, revision: number) {
      const scene = await gui(action);
      if (!scene.ok) throw Error(scene.message);
      const sceneSet = scene.data.setId;
      const options = scene.data.candidates as { id: string; label: string }[];
      expect(options.map(row => row.label)).toEqual(Array.from({ length: 6 }, (_, index) => '盲看 ' + String(index + 1)));
      expect(await gui({ kind: 'intent-reveal', setId: sceneSet, expectedRevision: revision })).toMatchObject({ ok: false });
      const values = new Map<string, { gaze: boolean; sound: number | undefined; project: typeof project }>();
      for (const { id } of options) {
        expect(await gui({ kind: 'preview', setId: sceneSet, candidateId: id, shotId: shot.id })).toMatchObject({ ok: true, data: { silent: false } });
        const watched = preview!;
        values.set(id, { gaze: JSON.stringify(gazeMotion(watched)) !== JSON.stringify(gazeMotion(before.project)), sound: clipTime(watched), project: watched });
        expect({ ...watched.shots[0], layers: before.project.shots[0]!.layers, audioClips: before.project.shots[0]!.audioClips }).toEqual(before.project.shots[0]);
        expect(watched.characters).toEqual(before.project.characters);
        expect(watched.directorStyles).toEqual(before.project.directorStyles);
        expect(await gui({ kind: 'intent-note', setId: sceneSet, candidateId: id, expectedRevision: revision, saw: '目光和声音', unclear: '导演决定太满' })).toMatchObject({ ok: true });
      }
      const reveal = await gui({ kind: 'intent-reveal', setId: sceneSet, expectedRevision: revision });
      if (!reveal.ok) throw Error(reveal.message);
      const rows = reveal.data.candidates as typeof options;
      const find = (label: string) => rows.find(row => row.label === label)!;
      const full = find('继承 · 目光与反应声'), gazeOnly = find('局部采用 · 只留继承目光'), soundOnly = find('局部采用 · 只留继承反应声');
      const none = find('自由 · 全不要，保留原表演'), soundException = find('破例 · 只改反应声节拍，保留继承目光'),
        gazeException = find('破例 · 只改目光节拍，保留继承反应声');
      expect(values.get(full.id)).toMatchObject({ gaze: true, sound: 950 });
      expect(values.get(gazeOnly.id)).toMatchObject({ gaze: true, sound: 1200 });
      expect(values.get(soundOnly.id)).toMatchObject({ gaze: false, sound: 950 });
      expect(values.get(none.id)).toMatchObject({ gaze: false, sound: 1200 });
      expect(values.get(soundException.id)).toMatchObject({ gaze: true, sound: 1300 });
      expect(gazeMotion(values.get(soundException.id)!.project)).toEqual(gazeMotion(values.get(full.id)!.project));
      expect(values.get(gazeException.id)).toMatchObject({ gaze: true, sound: 950 });
      expect(gazeMotion(values.get(gazeException.id)!.project)).not.toEqual(gazeMotion(values.get(full.id)!.project));
      return { sceneSet, full, gazeOnly, soundOnly, none, gazeException };
    }
    const approvedScene = await reviewedScene(sceneStart, before.revision);
    const sceneConfirm = { kind: 'confirm', setId: approvedScene.sceneSet, candidateId: approvedScene.gazeOnly.id, expectedRevision: before.revision, directorNote: '太满，只留目光' };
    expect(await gui({ ...gazeStart, comparison: { ...comparison, token: '0'.repeat(64) } })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    const glimpse = await gui(gazeStart);
    expect(glimpse).toMatchObject({ ok: true, data: { comparisonStatus: 'approved-scene-checked' } });
    if (!glimpse.ok) throw Error(glimpse.message);
    const gazeSet = glimpse.data.setId;
    for (const { id } of glimpse.data.candidates as { id: string }[]) {
      expect(await gui({ kind: 'preview', setId: gazeSet, candidateId: id, shotId: shot.id })).toMatchObject({ ok: true });
      expect(await gui({ kind: 'intent-note', setId: gazeSet, candidateId: id, expectedRevision: before.revision, saw: '道具目光', unclear: '意图未知' })).toMatchObject({ ok: true });
    }
    const gazeReveal = await gui({ kind: 'intent-reveal', setId: gazeSet, expectedRevision: before.revision });
    if (!gazeReveal.ok) throw Error(gazeReveal.message);
    const gazeChoice = (gazeReveal.data.candidates as { id: string; label: string }[]).find(row => row.label.startsWith('继承'))!;
    const gazeConfirm = { kind: 'confirm', setId: gazeSet, candidateId: gazeChoice.id, expectedRevision: before.revision, directorNote: '局部目光而非特写' };
    expect(await gui({ ...start, comparison: { ...comparison, token: '0'.repeat(64) } })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    await rm(voiceFile);
    const { comparison: _reference, ...localStart } = start;
    void _reference;
    expect(await gui(localStart)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT', message: expect.stringContaining('实际素材版本') });
    await writeFile(voiceFile, wave);
    const begun = await gui(start);
    expect(begun).toMatchObject({ ok: true, data: { comparisonStatus: 'approved-scene-checked', soundMediaEvidence: 'actual-file-digests' } });
    if (!begun.ok) throw Error(begun.message);
    const candidates = begun.data.candidates as { id: string; label: string }[], setId = begun.data.setId;
    for (const { id } of candidates) {
      expect(await gui({ kind: 'preview', setId, candidateId: id, shotId: shot.id })).toMatchObject({ ok: true, data: { silent: false } });
      expect(await gui({ kind: 'intent-note', setId, candidateId: id, expectedRevision: before.revision, saw: '声画', unclear: '不清楚人物' })).toMatchObject({ ok: true });
    }
    const reveal = await gui({ kind: 'intent-reveal', setId, expectedRevision: before.revision });
    if (!reveal.ok) throw Error(reveal.message);
    const candidate = (reveal.data.candidates as typeof candidates).find(row => row.label.startsWith('继承'))!;
    const confirm = { kind: 'confirm', setId, candidateId: candidate.id, expectedRevision: before.revision, directorNote: '不突然特写' };
    const changedWave = Buffer.from(wave); changedWave.writeInt16LE(-1234, 44);
    await writeFile(reactionFile, changedWave);
    expect(await gui({ ...confirm, acceptPartialMedia: true }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT', message: expect.stringContaining('实际素材版本') });
    expect(await gui({ ...sceneConfirm, acceptPartialMedia: true })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT', message: expect.stringContaining('实际素材版本') });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    await writeFile(reactionFile, wave);
    await data({ action: 'withdraw-approval', resourceRecordId: 'approved-scene', approvalScope: { kind: 'series' }, performanceUsage: 'example' });
    expect(await gui(sceneConfirm)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT', message: expect.stringContaining('对照的原戏') });
    await gui({ kind: 'release', setId: approvedScene.sceneSet });
    expect(await gui(gazeConfirm)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT', message: expect.stringContaining('对照的原戏') });
    await gui({ kind: 'release', setId: gazeSet });
    expect(await gui(confirm)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT', message: expect.stringContaining('对照的原戏') });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(await readFile(path.join(sourceRoot, 'project.json'))).toEqual(oldBytes);
    await gui({ kind: 'release', setId });
    // A local style switch goes through Main's durable receipt store and
    // normal sound-media verification, not a renderer-supplied receipt body.
    async function chooseSound(action: object, label: string) {
      const current = editorProjectStore.getSnapshot()!;
      const started = await gui({ ...action, expectedRevision: current.revision });
      if (!started.ok) throw Error(started.message);
      expect(started.data.soundMediaEvidence).toBe('actual-file-digests');
      const group = started.data.setId;
      for (const { id } of started.data.candidates as { id: string }[]) {
        expect(await gui({ kind: 'preview', setId: group, candidateId: id, shotId: shot.id })).toMatchObject({ ok: true });
        expect(await gui({ kind: 'intent-note', setId: group, candidateId: id, expectedRevision: current.revision,
          saw: '反应声音', unclear: '节拍待选' })).toMatchObject({ ok: true });
      }
      const shown = await gui({ kind: 'intent-reveal', setId: group, expectedRevision: current.revision });
      if (!shown.ok) throw Error(shown.message);
      const choice = (shown.data.candidates as { id: string; label: string }[]).find(row => row.label.startsWith(label))!;
      const result = await gui({ kind: 'confirm', setId: group, candidateId: choice.id, expectedRevision: current.revision,
        directorNote: '局部反应声', reviewOccurrence: { shotId: shot.id, sequenceId, occurrenceId } });
      if (!result.ok) throw Error(result.message);
      expect(result.data).toMatchObject({ changed: true, directorReviewStatus: 'recorded' });
      return result.data.directorReviewId;
    }
    const oldSound = await chooseSound(localStart, '继承');
    const oldSoundRevision = editorProjectStore.getSnapshot()!.revision;
    expect(await gui({ ...localStart, replaceReviewId: randomUUID(), expectedRevision: oldSoundRevision }))
      .toMatchObject({ ok: false });
    expect(clipTime(editorProjectStore.getSnapshot()!.project)).toBe(950);
    const soundSwitch = await chooseSound({ ...localStart, replaceReviewId: oldSound, exceptionDelayMs: 450 }, '破例');
    expect(clipTime(editorProjectStore.getSnapshot()!.project)).toBe(1250);
    expect(await wire.rehearsal({ name: 'director.review', session: { sessionId: wire.sessionId, projectId: project.id, instanceId },
      expectedRevision: editorProjectStore.getSnapshot()!.revision, action: { kind: 'detail', reviewId: soundSwitch, receiptMode: 'brief' } }))
      .toMatchObject({ ok: true, data: { summary: { styleChoice: { soundSwitch: { previousReviewId: oldSound, freeStartMs: 1200 } } } } });
    expect(editorProjectStore.undo()).toBe(true);
    expect(clipTime(editorProjectStore.getSnapshot()!.project)).toBe(950);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
    const { comparison: _gazeReference, ...localGaze } = gazeStart;
    void _gazeReference;
    const localRevision = editorProjectStore.getSnapshot()!.revision;
    const local = await gui({ ...localGaze, expectedRevision: localRevision });
    if (!local.ok) throw Error(local.message);
    const localSet = local.data.setId;
    for (const { id } of local.data.candidates as { id: string }[]) {
      expect(await gui({ kind: 'preview', setId: localSet, candidateId: id, shotId: shot.id })).toMatchObject({ ok: true });
      expect(await gui({ kind: 'intent-note', setId: localSet, candidateId: id, expectedRevision: localRevision, saw: '局部目光', unclear: '意图未知' })).toMatchObject({ ok: true });
    }
    const names = await gui({ kind: 'intent-reveal', setId: localSet, expectedRevision: editorProjectStore.getSnapshot()!.revision });
    if (!names.ok) throw Error(names.message);
    const localChoice = (names.data.candidates as { id: string; label: string }[]).find(row => row.label.startsWith('继承'))!;
    expect(await gui({ kind: 'confirm', setId: localSet, candidateId: localChoice.id, expectedRevision: localRevision, directorNote: '局部目光' }))
      .toMatchObject({ ok: true, data: { changed: true } });
    const adopted = editorProjectStore.getSnapshot()!.project;
    expect(adopted.shots[0]!.layers.find(row => row.id === bone.layerId)?.shotMotion)
      .not.toEqual(before.project.shots[0]!.layers.find(row => row.id === bone.layerId)?.shotMotion);
    expect(adopted.shots[0]!.audioClips).toEqual(before.project.shots[0]!.audioClips);
    expect(adopted.directorStyles).toEqual(before.project.directorStyles);
    const saved = await projects.save(root, adopted);
    expect((await projects.openReadOnly(root)).project).toEqual(saved.project);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
    const { comparison: _sceneGazeReference, ...unreferencedGaze } = sceneStart.gaze;
    void _sceneGazeReference;
    for (const pick of ['none', 'gazeOnly', 'soundOnly', 'full'] as const) {
      const current = editorProjectStore.getSnapshot()!;
      const group = await reviewedScene({ ...sceneStart, gaze: unreferencedGaze, expectedRevision: current.revision }, current.revision);
      expect(editorProjectStore.getSnapshot()).toBe(current);
      const confirmation = await gui({ kind: 'confirm', setId: group.sceneSet, candidateId: group[pick].id, expectedRevision: current.revision, directorNote: pick, ...(pick === 'full' && {
        reviewOccurrence: { shotId: shot.id, sequenceId, occurrenceId },
      }) });
      expect(confirmation).toMatchObject({ ok: true, data: { changed: pick !== 'none' } });
      if (!confirmation.ok) throw Error(confirmation.message);
      const result = editorProjectStore.getSnapshot()!.project;
      if (pick === 'gazeOnly' || pick === 'full') expect(gazeMotion(result)).not.toEqual(gazeMotion(before.project));
      else expect(gazeMotion(result)).toEqual(gazeMotion(before.project));
      expect(clipTime(result)).toBe(pick === 'soundOnly' || pick === 'full' ? 950 : 1200);
      if (pick !== 'none') {
        const savedScene = await projects.save(root, result);
        expect((await projects.openReadOnly(root)).project).toEqual(savedScene.project);
        if (pick === 'full') {
          // A later manual sound change must protect both sound endpoints;
          // the independent adopted gaze may still be reverted via one review.
          const review = (action: object) => wire.rehearsal({ name: 'director.review',
            session: { sessionId: wire.sessionId, projectId: project.id, instanceId },
            expectedRevision: editorProjectStore.getSnapshot()!.revision, action });
          const reviewId = confirmation.data.directorReviewId;
          expect(typeof reviewId).toBe('string');
          const detail = await review({ kind: 'detail', reviewId, receiptMode: 'brief' });
          expect(detail).toMatchObject({ ok: true, data: { summary: { styleChoice: {
            mode: 'style-scene', shotId: shot.id, label: '继承 · 目光与反应声', startMs: 0, endMs: 1600,
            candidateId: group.full.id, ruleId: 'author', source: expect.stringContaining('author'),
          } } } });
          const switchScene = async (replaceReviewId: unknown, label: string, kept?: 'sound' | 'gaze') => {
            const expectedRevision = editorProjectStore.getSnapshot()!.revision;
            const scene = await gui({ ...sceneStart, gaze: unreferencedGaze, expectedRevision, replaceReviewId });
            if (!scene.ok) throw Error(scene.message);
            const { setId } = scene.data;
            expect(scene.data.keptStyleChannel).toBe(kept);
            const options = scene.data.candidates as { id: string }[];
            expect(options).toHaveLength(kept ? 3 : 6);
            for (const { id: candidateId } of options) {
              expect(await gui({ kind: 'preview', setId, candidateId, shotId: shot.id })).toMatchObject({ ok: true });
              if (kept === 'sound') expect(clipTime(preview!)).toBe(975);
              expect(await gui({ kind: 'intent-note', setId, candidateId, expectedRevision, saw: '比较节拍', unclear: '再看一次' })).toMatchObject({ ok: true });
            }
            const reveal = await gui({ kind: 'intent-reveal', setId, expectedRevision });
            if (!reveal.ok) throw Error(reveal.message);
            const candidateId = (reveal.data.candidates as { id: string; label: string }[]).find(row => row.label.startsWith(label))!.id;
            const applied = await gui({ kind: 'confirm', setId, candidateId, expectedRevision, directorNote: label,
              reviewOccurrence: { shotId: shot.id, sequenceId, occurrenceId } });
            expect(applied).toMatchObject({ ok: true, data: { changed: true, directorReviewId: expect.any(String) } });
            if (!applied.ok) throw Error(applied.message);
            return applied.data.directorReviewId;
          };
          const second = await switchScene(reviewId, '破例 · 只改目光');
          expect(clipTime(editorProjectStore.getSnapshot()!.project)).toBe(950);
          expect(gazeMotion(editorProjectStore.getSnapshot()!.project)).not.toEqual(gazeMotion(result));
          await switchScene(second, '自由');
          expect(editorProjectStore.getSnapshot()!.project).toEqual({ ...before.project, updatedAt: expect.any(String) });
          expect(editorProjectStore.undo() && editorProjectStore.undo()).toBe(true);
          expect(editorProjectStore.getSnapshot()!.project).toEqual(result);
          editorProjectStore.editProject(p => ProjectSchema.parse({ ...p, shots: p.shots.map(s => s.id === shot.id ?
            { ...s, audioClips: before.project.shots[0]!.audioClips } : s) }), '把声音手动移回原位');
          const manualStart = await gui({ ...sceneStart, gaze: unreferencedGaze, expectedRevision: editorProjectStore.getSnapshot()!.revision,
            replaceReviewId: reviewId });
          expect(manualStart).toMatchObject({ ok: true, data: { keptStyleChannel: 'sound', candidates: expect.any(Array) } });
          expect(editorProjectStore.undo()).toBe(true);
          for (const changedId of [clipId, voiceId]) {
            editorProjectStore.editProject(p => ProjectSchema.parse({ ...p, shots: p.shots.map(s => s.id === shot.id ?
              { ...s, audioClips: s.audioClips.map(clip => clip.id === changedId ? { ...clip, offsetMs: 15 } : clip) } : s) }), '手调起剪点');
            expect(await gui({ ...sceneStart, gaze: unreferencedGaze, expectedRevision: editorProjectStore.getSnapshot()!.revision,
              replaceReviewId: reviewId })).toMatchObject({ ok: true, data: { keptStyleChannel: 'sound' } });
            expect(editorProjectStore.undo()).toBe(true);
          }
          editorProjectStore.editProject(p => ProjectSchema.parse({ ...p, shots: p.shots.map(s => s.id === shot.id ?
            { ...s, audioClips: s.audioClips.map(clip => clip.id === clipId ? { ...clip, startMs: 975, endMs: 1075 } : clip) } : s) }), '手修声音');
          const protectedReview = await switchScene(reviewId, '破例', 'sound');
          expect(clipTime(editorProjectStore.getSnapshot()!.project)).toBe(975);
          expect(gazeMotion(editorProjectStore.getSnapshot()!.project)).not.toEqual(gazeMotion(result));
          await switchScene(protectedReview, '自由', 'sound');
          expect(clipTime(editorProjectStore.getSnapshot()!.project)).toBe(975);
          expect(gazeMotion(editorProjectStore.getSnapshot()!.project)).toEqual(gazeMotion(before.project));
          expect(editorProjectStore.undo() && editorProjectStore.undo()).toBe(true);
          const previewReverse = await review({ kind: 'reverse', reviewId, preserveConflicts: true, preview: true });
          expect(previewReverse).toMatchObject({ ok: true, data: { conflicts: [], keptConflicts: expect.any(Array), wouldChange: true } });
          const reverse = { kind: 'reverse', reviewId, preserveConflicts: true, operationId: randomUUID() };
          const pending = await review(reverse);
          expect(pending).toMatchObject({ ok: true, data: { status: 'reversed', directorReviewStatus: 'pending' } });
          const afterReverse = editorProjectStore.getSnapshot();
          const applied = await review({ ...reverse, receiptOnly: true });
          expect(applied).toMatchObject({ ok: true, data: { status: 'reversed', directorReviewStatus: 'recorded', recovered: true, changed: false } });
          expect(editorProjectStore.getSnapshot()).toBe(afterReverse);
          expect(await review(reverse)).toMatchObject({ ok: true, data: { status: 'reversed', recovered: true, changed: false } });
          expect(editorProjectStore.getSnapshot()).toBe(afterReverse);
          expect(clipTime(editorProjectStore.getSnapshot()!.project)).toBe(975);
          expect(gazeMotion(editorProjectStore.getSnapshot()!.project)).toEqual(gazeMotion(before.project));
          if (!applied.ok) throw Error(applied.message);
          const restore = await review({ kind: 'restore', reviewId: applied.data.directorReviewId, operationId: randomUUID() });
          expect(restore).toMatchObject({ ok: true, data: { status: 'restored' } });
          expect(clipTime(editorProjectStore.getSnapshot()!.project)).toBe(975);
          expect(gazeMotion(editorProjectStore.getSnapshot()!.project)).toEqual(gazeMotion(result));
          expect(editorProjectStore.undo()).toBe(true);
          expect(editorProjectStore.undo()).toBe(true);
          expect(editorProjectStore.undo()).toBe(true);
        }
        expect(editorProjectStore.undo()).toBe(true);
      }
      expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
      await gui({ kind: 'release', setId: group.sceneSet });
    }
    // The exact same source appears again. The Main process must persist
    // the private scene receipt, including reversals, against its own Take.
    const repeat = randomUUID();
    editorProjectStore.editProject(p => ProjectSchema.parse({ ...p, activeEditorialSequenceId: sequenceId,
      editorialSequences: p.editorialSequences!.map(sequence => ({ ...sequence, occurrences: [
        ...sequence.occurrences, { ...sequence.occurrences[0], id: repeat },
      ] })) }), '再出场一次');
    const revision = editorProjectStore.getSnapshot()!.revision;
    const privateGroup = await reviewedScene({ ...sceneStart, gaze: unreferencedGaze, expectedRevision: revision,
      privateOccurrence: { sequenceId, occurrenceId: repeat, takeId: null } }, revision);
    const adopt = { kind: 'confirm', setId: privateGroup.sceneSet, candidateId: privateGroup.full.id, expectedRevision: revision, directorNote: '只改第二次' };
    const mismatched = await gui({ ...adopt, reviewOccurrence: { shotId: shot.id, sequenceId, occurrenceId } });
    expect(mismatched.ok && mismatched.data.changed).toBeFalsy();
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revision);
    const privatePick = await gui({ ...adopt, reviewOccurrence: { shotId: shot.id, sequenceId, occurrenceId: repeat } });
    expect(privatePick).toMatchObject({ ok: true, data: { changed: true, directorReviewStatus: 'recorded' } });
    if (!privatePick.ok) throw Error(privatePick.message);
    const compareRepeats = (p: typeof project, expected: number) => {
      const spans = editorialClock(p).spans;
      expect(p.shots).toEqual(before.project.shots);
      expect(spans[0]!.shot).toEqual(before.project.shots[0]);
      expect(spans[1]!.shot.audioClips.find(row => row.id === clipId)?.startMs).toBe(expected);
    };
    const savedPrivate = await projects.save(root, editorProjectStore.getSnapshot()!.project);
    compareRepeats((await projects.openReadOnly(root)).project, 950);
    const privateRevision = editorProjectStore.getSnapshot()!.revision;
    const selectedTake = savedPrivate.project.editorialSequences![0]!.occurrences[1]!.takeId;
    expect(savedPrivate.project.shotTakes![0]!.takes.find(row => row.id === selectedTake)?.name).toBe('出镜 2 · 风格');
    const privateChange = await reviewedScene({ ...sceneStart, gaze: unreferencedGaze, expectedRevision: privateRevision,
      privateOccurrence: { sequenceId, occurrenceId: repeat, takeId: selectedTake }, replaceReviewId: privatePick.data.directorReviewId }, privateRevision);
    expect(await gui({ ...adopt, expectedRevision: privateRevision, setId: privateChange.sceneSet, candidateId: privateChange.gazeException.id,
      reviewOccurrence: { shotId: shot.id, sequenceId, occurrenceId: repeat } }))
      .toMatchObject({ ok: true, data: { changed: true, directorReviewStatus: 'recorded' } });
    const switchedShot = editorialClock(editorProjectStore.getSnapshot()!.project).spans[1]!.shot;
    expect(editorProjectStore.undo()).toBe(true);
    const resumed = await gui({ kind: 'resume', draftId: privateChange.gazeException.id, expectedRevision: editorProjectStore.getSnapshot()!.revision });
    if (!resumed.ok) throw Error(resumed.message);
    expect(resumed).toMatchObject({ ok: true, data: { status: 'resumed', repairReadOnly: true } });
    expect(await gui({ kind: 'preview', setId: resumed.data.setId, candidateId: (resumed.data.candidate as { id: string }).id, shotId: shot.id }))
      .toMatchObject({ ok: true });
    expect(preview!.shots[0]).toEqual(switchedShot);
    const revise = (kind: string, reviewId: unknown) => wire.rehearsal({ name: 'director.review',
      session: { sessionId: wire.sessionId, projectId: project.id, instanceId },
      expectedRevision: editorProjectStore.getSnapshot()!.revision, action: { kind, reviewId, operationId: randomUUID() } });
    const reversed = await revise('reverse', privatePick.data.directorReviewId);
    expect(reversed).toMatchObject({ ok: true, data: { status: 'reversed', directorReviewStatus: 'recorded' } });
    if (!reversed.ok) throw Error(reversed.message);
    compareRepeats(editorProjectStore.getSnapshot()!.project, 1200);
    expect(await revise('restore', reversed.data.directorReviewId)).toMatchObject({ ok: true, data: { status: 'restored' } });
    expect(editorProjectStore.getSnapshot()!.project.shotTakes).toEqual(savedPrivate.project.shotTakes);
    for (let step = 0; step < 4; step++) expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
    // Re-approve the exact historical evidence after the explicit withdrawal.
    const newProof = await data({ action: 'review-performance', resourceRecordId: 'approved-scene' });
    await data({ action: 'approve-resource', resourceRecordId: 'approved-scene',
      expectedDefinitionHash: String(newProof.definitionHash), expectedPerformanceHash: String(newProof.performanceHash),
      expectedSceneContextHash: String(newProof.sceneContextHash),
      approval: { scope: { kind: 'series' }, director: 'Director', note: '重新认可',
        performance: { ...selection, reasonAuthor: 'Director', conditions: '原声', purpose: '礼让', usage: 'example' } } });
    const approved = await data({ action: 'search-performances', episodeId: 'new', terms: ['礼让'] });
    const refreshed = (approved.rows as SeriesPerformanceSearchRow[])[0]?.source?.context?.occurrence;
    if (!refreshed) throw Error('Expected reapproved comparison');
    const reference = { ...comparison, token: refreshed.token };
    const state = editorProjectStore.getSnapshot()!;
    const linked = await reviewedScene({ ...sceneStart, expectedRevision: state.revision,
      sound: { ...sceneStart.sound, comparison: reference },
      gaze: { ...sceneStart.gaze, comparison: { ...reference, relationship: 'callback' } } }, state.revision);
    const adoptedReference = await gui({ kind: 'confirm', setId: linked.sceneSet, candidateId: linked.full.id,
      expectedRevision: state.revision, directorNote: '明确两通道参考' });
    if (!adoptedReference.ok) throw Error(adoptedReference.message);
    expect(adoptedReference.data.directorReviewStatus).toBe('recorded');
    const detail = await wire.rehearsal({ name: 'director.review', session: { sessionId: wire.sessionId, projectId: project.id, instanceId },
      expectedRevision: editorProjectStore.getSnapshot()!.revision,
      action: { kind: 'detail', reviewId: adoptedReference.data.directorReviewId, receiptMode: 'brief' } });
    expect(detail).toMatchObject({ ok: true, data: { summary: { styleChoice: { references: [
      { channel: 'sound', selection: reference.selection, relationship: 'avoid-repeat' },
      { channel: 'gaze', selection: reference.selection, relationship: 'callback' },
    ] } } } });
    expect(JSON.stringify(detail)).not.toContain(refreshed.token);
    const nextRevision = editorProjectStore.getSnapshot()!.revision;
    const referencedSwitch = await reviewedScene({ ...sceneStart, expectedRevision: nextRevision,
      replaceReviewId: adoptedReference.data.directorReviewId, sound: { ...sceneStart.sound, comparison: reference },
      gaze: { ...sceneStart.gaze, comparison: { ...reference, relationship: 'callback' } } }, nextRevision);
    const adoptedGaze = await gui({ kind: 'confirm', setId: referencedSwitch.sceneSet, candidateId: referencedSwitch.gazeOnly.id,
      expectedRevision: nextRevision, directorNote: '只保留目光参考' });
    if (!adoptedGaze.ok) throw Error(adoptedGaze.message);
    const referencedDetail = await wire.rehearsal({ name: 'director.review',
      session: { sessionId: wire.sessionId, projectId: project.id, instanceId }, expectedRevision: editorProjectStore.getSnapshot()!.revision,
      action: { kind: 'detail', reviewId: adoptedGaze.data.directorReviewId, receiptMode: 'brief' } });
    expect(referencedDetail).toMatchObject({ ok: true, data: { summary: { styleChoice: { references: [
      { channel: 'gaze', selection: reference.selection, relationship: 'callback' },
    ] } } } });
    expect(await readFile(path.join(sourceRoot, 'project.json'))).toEqual(oldBytes);
  } finally { wire.stop(); editorProjectStore.clear(); await rm(dir, { recursive: true, force: true }); }
}, 30000);

it('dispatches a formal prop revision write only after Main checks both managed file digests', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-prop-media-'));
  const root = path.join(dir, 'prop.pandastage'), projects = new ProjectService();
  const created = await projects.create(root, { name: '原著道具' });
  const original = encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(17, 99, 233, 255) });
  const replacement = encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(44, 99, 233, 255) });
  const third = encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(77, 99, 233, 255) });
  const sourceId = randomUUID(), replacementId = randomUUID(), thirdId = randomUUID(), operationId = randomUUID();
  const fixture = buildProject();
  const assets = await Promise.all([original, replacement, third].map(async (bytes, index) => {
    const id = [sourceId, replacementId, thirdId][index]!;
    const relativePath = 'assets/' + id + '.png';
    await writeFile(path.join(root, relativePath), bytes);
    return { ...fixture.assets[0]!, id, kind: 'image' as const, usage: 'prop' as const,
      relativePath, width: 1, height: 1, sha256: createHash('sha256').update(bytes).digest('hex') };
  }));
  const sourceRecordId = randomUUID(), workId = randomUUID(), sequenceId = randomUUID(), pictureOccurrenceId = randomUUID();
  const shot = ProjectSchema.parse({ ...fixture, assets: [...fixture.assets, ...assets], shots: fixture.shots.map(row => ({ ...row,
    layers: row.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, source:{kind:'asset',assetId:sourceId} } : layer),
  })) }).shots[0]!;
  const at = {chapter:'chapter',start:1,end:1};
  const causalQuery = { name:'query', target:{ kind:'script-source', sourceId:sourceRecordId, causalReview:{
    sourceVersion:'V1', sequenceId, affectedOccurrenceIds:[pictureOccurrenceId], operation:'delete-scene',
    bindings:[{clueKey:'clue',cueIndex:0,occurrenceId:pictureOccurrenceId,shotId:shot.id,takeId:null,
      targetId:IDS.layerAsset,role:'prop',mustKeep:true,reason:'original clue'}],
  } } };
  await projects.save(root, ProjectSchema.parse({ ...fixture, id: created.project.id, assets: [...fixture.assets, ...assets], shots:[shot],
    editorialSequences:[{id:sequenceId,name:'original cut',occurrences:[{id:pictureOccurrenceId,shotId:shot.id,sourceInMs:0,sourceOutMs:500}]}],
    genesisScriptSources:[{id:sourceRecordId,name:'original',shots:[{shotId:shot.id,scriptName:shot.name,name:shot.name,
      durationMs:shot.durationMs,stagingIntent:'original',layerIds:shot.layers.map(layer=>layer.id),dialogues:[],performances:[],
      snapshot:JSON.stringify(shot)}],adaptationBindings:[{index:0,shotId:shot.id}],
      originalPictureAssets:[{shotId:shot.id,layerId:IDS.layerAsset,assetId:sourceId,sha256:assets[0]!.sha256}],
      adaptation:{workId,version:'V1',title:'original',readThrough:at,excerpts:[{key:'excerpt',at,text:'ledger'}],
        claims:[{key:'fact',kind:'fact',sourceKeys:['excerpt'],text:'ledger'}],
        clues:[{key:'clue',text:'ledger',claimKeys:['fact'],occurred:1,sourceReveal:1,adaptationRevealMs:0,knowledge:[],
          cues:[{channel:'picture',atMs:100,reference:'ledger',disposition:'check'}]}],
        links:[{block:1,sourceKeys:['excerpt'],clueKeys:['clue'],action:'keep',reason:'original'}]}}]
  }));
  editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
  const initial = editorProjectStore.getSnapshot()!, instanceId = editorProjectStore.getProjectInstanceId()!;
  let verifiedDispatches = 0, actualTransactions = false, forceUnknown = false;
  let cutVerifiedDispatches = 0;
  let cutScopeGate: { queries: number; change: () => Promise<void> } | undefined;
  const wire = await openWire(dir, request => {
    if (request.command.name === 'script.causal-cut.verified') cutVerifiedDispatches++;
    if (request.command.name === 'script.prop-revision.verified') {
      verifiedDispatches++;
      if (!actualTransactions) return { ok: true, data: { checked: true } };
      if (forceUnknown) return { ok: false, code: 'TIMEOUT', outcomeUnknown: true, message: '待核对' };
    }
    const result = executeDesktopAutomation(request, () => false);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false,
      navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    // The workbench first queries the editor, then Main obtains the initial
    // cut scope and finally rechecks it after the actual picture pin. Hold
    // that last reply until the external file change has happened; the editor
    // project/revision intentionally remains untouched.
    if (cutScopeGate && request.command.name === 'query' && request.command.target.kind === 'project' &&
        ++cutScopeGate.queries === 3) return cutScopeGate.change().then(() => result);
    return result;
  }, undefined, () => true, currentRoot => currentRoot === root ? {
    ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId()!, dirty: false,
  } : null);
  const client = startClient(wire.file);
  const session = { sessionId: wire.sessionId, projectId: initial.project.id, instanceId };
  const occurrenceId = randomUUID();
  const command = { name: 'script.prop-revision', session, expectedRevision: initial.revision, action: {
    kind: 'apply', confirm: true, expectedDigest: 'a'.repeat(64), request: {
      sourceId: randomUUID(), operationId, review: { sourceAssetId: sourceId, replacementAssetId: replacementId,
        occurrenceId, targetId: IDS.layerAsset, compare: { workId: randomUUID(), version: 'V2', replacements: [], removedKeys: [] },
        causalReview: { sourceVersion: 'V1', sequenceId: randomUUID(), affectedOccurrenceIds: [occurrenceId], operation: 'delete-scene', bindings: [] },
      },
    },
  } };
  try {
    expect((await client.send({ name: 'bind', projectId: initial.project.id, instanceId })).result.ok).toBe(true);
    const query = {...causalQuery,snapshot:{...session,revision:initial.revision}};
    const bindingRequest = {sourceId:sourceRecordId,sourceVersion:'V1',sequenceId,operationId:randomUUID(),
      binding:causalQuery.target.causalReview.bindings[0]!};
    const bindingCommand = {name:'script.causal-binding',session,expectedRevision:initial.revision};
    const bindingPlan = (await client.send({...bindingCommand,action:{kind:'plan',request:bindingRequest}})).result;
    expect(bindingPlan).toMatchObject({ok:true,data:{status:'preview-only'}});
    const confirmBinding = {...bindingCommand,action:{kind:'confirm',request:bindingRequest,
      expectedProof:bindingPlan.data.receipt.proof,confirm:true}};

    expect((await client.send(query)).result).toMatchObject({ok:true,data:{causalReview:{rows:[
      {status:'located',pictureAsset:{assetId:sourceId,mediaEvidence:'actual-file-digest'}}]}}});
    await writeFile(path.join(root, assets[0]!.relativePath), replacement);
    expect((await client.send(query)).result).toMatchObject({ok:true,data:{causalReview:{rows:[{status:'unknown'}]}}});
    expect((await client.send(confirmBinding)).result).toMatchObject({ok:false,code:'REVISION_CONFLICT'});
    expect(editorProjectStore.getSnapshot()!.project.genesisScriptSources![0]!.causalBindings).toBeUndefined();
    await rm(path.join(root, assets[0]!.relativePath));
    expect((await client.send(query)).result).toMatchObject({ok:true,data:{causalReview:{rows:[{status:'unknown'}]}}});
    await writeFile(path.join(root, assets[0]!.relativePath), original);
    expect((await client.send(command)).result).toMatchObject({ ok: true, data: { checked: true } });
    expect(verifiedDispatches).toBe(1);
    const later = { ...command, action: { ...command.action, request: { ...command.action.request, operationId: randomUUID(),
      review: { ...command.action.request.review, baseVersion: 'V2', sourceAssetId: replacementId, replacementAssetId: thirdId,
        compare: { ...command.action.request.review.compare, version: 'V3' } } } } };
    expect((await client.send(later)).result).toMatchObject({ ok: true });
    expect(verifiedDispatches).toBe(2);
    await writeFile(path.join(root, assets[1]!.relativePath), original);
    expect((await client.send(later)).result).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect((await client.send(command)).result).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(verifiedDispatches).toBe(2);
    expect((await client.send({ ...command, name: 'script.prop-revision.verified' })).result).toMatchObject({ ok: false });
    expect(verifiedDispatches).toBe(2);
    expect((await client.send({...confirmBinding,name:'script.causal-binding.verified'})).result).toMatchObject({ok:false});
    expect((await client.send(confirmBinding)).result).toMatchObject({ok:true,data:{status:'confirmed'}});
    expect(editorProjectStore.getSnapshot()!.project.genesisScriptSources![0]!.causalBindings).toHaveLength(1);
    const omission = {...query,snapshot:{...session,revision:editorProjectStore.getSnapshot()!.revision},
      target:{...causalQuery.target,causalReview:{...causalQuery.target.causalReview,bindings:[]}}};
    expect((await client.send(omission)).result).toMatchObject({ok:true,data:{causalReview:{rows:[
      {confirmationId:bindingRequest.operationId,status:'located',pictureAsset:{mediaEvidence:'actual-file-digest'}}]}}});
    // The trusted creator uses precisely the existing IPC → private Main
    // loopback → authoritative bytes check → native transaction route.
    actualTransactions = true;
    await writeFile(path.join(root, assets[1]!.relativePath), replacement);
    const simpleShot = { ...initial.project.shots[0]!, timelineEvents: [], audioClips: [], dialogueAnchors: [], effectCues: [],
      layers: initial.project.shots[0]!.layers.filter(layer => layer.id === IDS.layerAsset || layer.id === shot.backgroundLayerId)
        .map(layer => ({ ...layer, locked: false, shotMotion: undefined })) };
    const native = ProjectSchema.parse({ ...initial.project, shots: [simpleShot] });
    const clean = ProjectSchema.parse({ ...native, genesisScriptSources: native.genesisScriptSources!.map(source => ({ ...source,
      shots: source.shots.map(base => ({ ...base, snapshot: stableReceiptJson(native.shots[0]!) })) })) });
    editorProjectStore.open(root, clean);
    const nativeScope = () => ({ sessionId: wire.sessionId, projectId: clean.id, instanceId: editorProjectStore.getProjectInstanceId()! });
    const nativeCommand = (action: unknown) => ({ name: 'script.prop-revision', session: nativeScope(),
      expectedRevision: editorProjectStore.getSnapshot()!.revision, action });
    const nativeRequest = { sourceId: sourceRecordId, operationId: randomUUID(), review: { sourceAssetId: sourceId,
      replacementAssetId: replacementId, occurrenceId: pictureOccurrenceId, targetId: IDS.layerAsset,
      compare: { workId, version: 'V2', replacements: [{ key: 'excerpt', at, text: 'receipt' }], removedKeys: [] },
      causalReview: causalQuery.target.causalReview } };
    const read = { ...causalQuery, snapshot: { ...nativeScope(), revision: editorProjectStore.getSnapshot()!.revision } };
    expect(await wire.rehearsal(read, false)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(await wire.rehearsal({ ...read, snapshot: { ...read.snapshot, projectId: randomUUID() } })).toMatchObject({ ok: false, code: 'STALE_SESSION' });
    expect(await wire.rehearsal({ ...read, snapshot: { ...read.snapshot, revision: read.snapshot.revision + 1 } })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(await wire.rehearsal(read)).toMatchObject({ ok: true, data: { causalReview: { rows: [{ status: 'located', pictureAsset: { mediaEvidence: 'actual-file-digest' } }] } } });
    await writeFile(path.join(root, assets[0]!.relativePath), replacement);
    expect(await wire.rehearsal(read)).toMatchObject({ ok: true, data: { causalReview: { rows: [{ status: 'unknown' }] } } });
    await writeFile(path.join(root, assets[0]!.relativePath), original);
    const bindNative = (action: unknown) => ({ name: 'script.causal-binding', session: nativeScope(),
      expectedRevision: editorProjectStore.getSnapshot()!.revision, action });
    const bindRequest = {...bindingRequest, operationId: randomUUID()};
    const bindPreview = await wire.rehearsal(bindNative({kind:'plan', request:bindRequest}));
    expect(bindPreview).toMatchObject({ok:true,data:{status:'preview-only'}});
    const bindConfirm = bindNative({kind:'confirm', request:bindRequest, expectedProof:bindPreview.data.receipt.proof, confirm:true});
    expect(await wire.rehearsal({...bindConfirm,name:'script.causal-binding.verified'})).toMatchObject({ok:false,code:'INVALID_REQUEST'});
    expect(await wire.rehearsal(bindConfirm,false)).toMatchObject({ok:false,code:'INVALID_REQUEST'});
    await writeFile(path.join(root, assets[0]!.relativePath), replacement);
    expect(await wire.rehearsal(bindConfirm)).toMatchObject({ok:false,code:'REVISION_CONFLICT'});
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    await writeFile(path.join(root, assets[0]!.relativePath), original);
    expect(await wire.rehearsal(bindConfirm)).toMatchObject({ok:true,data:{status:'confirmed'}});
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const savedBindingProject = editorProjectStore.getSnapshot()!.project;
    editorProjectStore.open(root, ProjectSchema.parse(JSON.parse(JSON.stringify(savedBindingProject))));
    const omittedNative = {...causalQuery,snapshot:{...nativeScope(),revision:editorProjectStore.getSnapshot()!.revision},
      target:{...causalQuery.target,causalReview:{...causalQuery.target.causalReview,bindings:[]}}};
    expect(await wire.rehearsal(omittedNative)).toMatchObject({ok:true,data:{causalReview:{rows:[{confirmationId:bindRequest.operationId,status:'located'}]}}});
    expect(await wire.rehearsal(bindNative({kind:'withdraw',sourceId:sourceRecordId,operationId:bindRequest.operationId,confirm:true}))).toMatchObject({ok:true,data:{status:'withdrawn'}});
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    editorProjectStore.open(root, clean);
    const nativeInitial = editorProjectStore.getSnapshot()!;
    const preview = await wire.rehearsal(nativeCommand({ kind: 'plan', request: nativeRequest }));
    expect(preview).toMatchObject({ ok: true, data: { status: 'preview-only' } });
    const apply = nativeCommand({ kind: 'apply', confirm: true, request: nativeRequest, expectedDigest: preview.data.receipt.beforeDigest });
    expect(await wire.rehearsal({ ...apply, name: 'script.prop-revision.verified' })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(await wire.rehearsal({ ...apply, projectRoot: '/arbitrary-path' })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(await wire.rehearsal(apply, false)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    await writeFile(path.join(root, assets[1]!.relativePath), original);
    expect(await wire.rehearsal(apply)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editorProjectStore.getSnapshot()).toBe(nativeInitial);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    await writeFile(path.join(root, assets[1]!.relativePath), replacement);
    forceUnknown = true;
    expect(await wire.rehearsal(apply)).toMatchObject({ ok: false, code: 'TIMEOUT', outcomeUnknown: true });
    expect(editorProjectStore.getSnapshot()).toBe(nativeInitial);
    forceUnknown = false;
    expect(await wire.rehearsal(apply)).toMatchObject({ ok: true, data: { status: 'applied', mediaFilesChecked: true } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)?.source).toEqual({ kind: 'asset', assetId: replacementId });
    expect(await wire.rehearsal(apply)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    const nextRequest = { ...nativeRequest, operationId: randomUUID(), review: { ...nativeRequest.review, baseVersion: 'V2',
      sourceAssetId: replacementId, replacementAssetId: thirdId, compare: { ...nativeRequest.review.compare, version: 'V3',
        replacements: [{ key: 'excerpt', at, text: 'new ticket' }] } } };
    const nextPlan = await wire.rehearsal(nativeCommand({ kind: 'plan', request: nextRequest }));
    expect(nextPlan).toMatchObject({ ok: true, data: { status: 'preview-only' } });
    expect(await wire.rehearsal(nativeCommand({ kind: 'apply', confirm: true, request: nextRequest,
      expectedDigest: nextPlan.data.receipt.beforeDigest }))).toMatchObject({ ok: true, data: { status: 'applied' } });
    const after = editorProjectStore.getSnapshot()!.project;
    expect(after.genesisScriptSources![0]!.propRevisions?.map(row => row.request.review.compare.version)).toEqual(['V2','V3']);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    editorProjectStore.open(root, ProjectSchema.parse(JSON.parse(JSON.stringify(after))));
    const reopened = editorProjectStore.getSnapshot()!;
    const withdraw = nativeCommand({ kind: 'withdraw', confirm: true, sourceId: sourceRecordId, operationId: nextRequest.operationId });
    await writeFile(path.join(root, assets[2]!.relativePath), original);
    expect(await wire.rehearsal(withdraw)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editorProjectStore.getSnapshot()).toBe(reopened);
    await writeFile(path.join(root, assets[2]!.relativePath), third);
    expect(await wire.rehearsal(withdraw)).toMatchObject({ ok: true, data: { status: 'withdrawn' } });
    expect(editorProjectStore.getSnapshot()!.project.genesisScriptSources![0]!.propRevisions?.map(row => row.request.review.compare.version)).toEqual(['V2']);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(await wire.rehearsal(nativeCommand({ kind: 'withdraw', confirm: true, sourceId: sourceRecordId,
      operationId: nativeRequest.operationId }))).toMatchObject({ ok: true, data: { status: 'withdrawn' } });
    expect(editorProjectStore.getSnapshot()!.project).toEqual(clean);
    const cutCommand=(action:unknown)=>({name:'script.causal-cut',session:nativeScope(),
      expectedRevision:editorProjectStore.getSnapshot()!.revision,action});
    // The same physical proof applies even to a simple duplicate-tail edit,
    // not only to the newly supported migration.
    const repeatedOccurrence=randomUUID();
    const repeated=ProjectSchema.parse({...clean,editorialSequences:clean.editorialSequences!.map(row=>({...row,
      occurrences:[...row.occurrences,{...row.occurrences[0]!,id:repeatedOccurrence}]}))});
    editorProjectStore.open(root,repeated);
    const ordinaryRequest={sourceId:sourceRecordId,operationId:randomUUID(),removeOccurrence:true,
      review:{...causalQuery.target.causalReview,affectedOccurrenceIds:[repeatedOccurrence]}};
    const ordinaryPlan=await wire.rehearsal(cutCommand({kind:'plan',request:ordinaryRequest}));
    expect(ordinaryPlan).toMatchObject({ok:true,data:{status:'preview-only'}});
    const ordinaryApply=cutCommand({kind:'apply',request:ordinaryRequest,expectedDigest:ordinaryPlan.data.receipt.beforeDigest});
    const beforeOrdinary=editorProjectStore.getSnapshot();
    await rm(path.join(root,assets[0]!.relativePath));
    expect(await wire.rehearsal(ordinaryApply)).toMatchObject({ok:false,code:'REVISION_CONFLICT'});
    expect(editorProjectStore.getSnapshot()).toBe(beforeOrdinary);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    await writeFile(path.join(root,assets[0]!.relativePath),original);
    // Both final path checks must use the same native resolver as the
    // asynchronous trusted byte pin, including the actual Windows casing.
    for (const file of [path.join(root, 'assets'), path.join(root, assets[0]!.relativePath)]) {
      expect(realpathSync.native(file)).toBe(await realpath(file));
    }
    const ordinaryApplied=await wire.rehearsal(ordinaryApply);
    expect(ordinaryApplied, JSON.stringify(ordinaryApplied)).toMatchObject({ok:true,data:{status:'applied',mediaFilesChecked:true,pictureAssetsChecked:1}});
    const ordinaryWithdraw=cutCommand({kind:'withdraw',sourceId:sourceRecordId,operationId:ordinaryRequest.operationId,confirm:true});
    const afterOrdinary=editorProjectStore.getSnapshot();
    await writeFile(path.join(root,assets[0]!.relativePath),replacement);
    expect(await wire.rehearsal(ordinaryWithdraw)).toMatchObject({ok:false,code:'REVISION_CONFLICT'});
    expect(editorProjectStore.getSnapshot()).toBe(afterOrdinary);
    await writeFile(path.join(root,assets[0]!.relativePath),original);
    const ordinaryWithdrawn=await wire.rehearsal(ordinaryWithdraw);
    expect(ordinaryWithdrawn, JSON.stringify(ordinaryWithdrawn)).toMatchObject({ok:true,data:{status:'withdrawn',mediaFilesChecked:true,pictureAssetsChecked:1}});
    expect(editorProjectStore.getSnapshot()!.project.editorialSequences).toEqual(repeated.editorialSequences);
    const noPicture=ProjectSchema.parse({...repeated,genesisScriptSources:repeated.genesisScriptSources!.map(owner=>({...owner,
      adaptation:{...owner.adaptation!,clues:[],links:owner.adaptation!.links.map(link=>({...link,clueKeys:[]}))}}))});
    editorProjectStore.open(root,noPicture);
    const noPictureRequest={...ordinaryRequest,operationId:randomUUID(),review:{...ordinaryRequest.review,bindings:[]}};
    const noPicturePlan=await wire.rehearsal(cutCommand({kind:'plan',request:noPictureRequest}));
    expect(noPicturePlan).toMatchObject({ok:true,data:{status:'preview-only'}});
    expect(await wire.rehearsal(cutCommand({kind:'apply',request:noPictureRequest,expectedDigest:noPicturePlan.data.receipt.beforeDigest})))
      .toMatchObject({ok:true,data:{status:'applied',mediaFilesChecked:false,pictureAssetsChecked:0}});
    expect(await wire.rehearsal(cutCommand({kind:'withdraw',sourceId:sourceRecordId,operationId:noPictureRequest.operationId,confirm:true})))
      .toMatchObject({ok:true,data:{status:'withdrawn',mediaFilesChecked:false,pictureAssetsChecked:0}});
    const tailId=randomUUID(),tailOccurrence=randomUUID(),tailLayer=randomUUID();
    const retainedLayer=randomUUID();
    const retainedShot=ProjectSchema.parse({...clean,editorialSequences:undefined,genesisScriptSources:undefined,
      shots:[{...clean.shots[0]!,layers:[...clean.shots[0]!.layers,{...clean.shots[0]!.layers.find(row=>row.id===IDS.layerAsset)!,
        id:retainedLayer,name:'independent clue',zIndex:100,source:{kind:'asset',assetId:thirdId}}]}]}).shots[0]!;
    const tail=ProjectSchema.parse({...clean,editorialSequences:undefined,genesisScriptSources:undefined,
      shots:[{...clean.shots[0]!,id:tailId,name:'repair shop',backgroundLayerId:null,
        layers:[{...clean.shots[0]!.layers.find(row=>row.id===IDS.layerAsset)!,id:tailLayer}]}]}).shots[0]!;
    const migrationBase=ProjectSchema.parse({...clean,shots:[retainedShot,tail],
      editorialSequences:clean.editorialSequences!.map(row=>({...row,occurrences:[...row.occurrences,
        {id:tailOccurrence,shotId:tailId,sourceInMs:0,sourceOutMs:500}]})),
      genesisScriptSources:clean.genesisScriptSources!.map(row=>({...row,shots:[{...row.shots[0]!,
        layerIds:retainedShot.layers.map(layer=>layer.id),snapshot:stableReceiptJson(retainedShot)},{...row.shots[0]!,
        shotId:tailId,layerIds:[tailLayer],snapshot:stableReceiptJson(tail)}],
        originalPictureAssets:[...row.originalPictureAssets!,{shotId:tailId,layerId:tailLayer,assetId:sourceId,sha256:assets[0]!.sha256},
          {shotId:retainedShot.id,layerId:retainedLayer,assetId:thirdId,sha256:assets[2]!.sha256}],
        adaptation:{...row.adaptation!,clues:[...row.adaptation!.clues.map(clue=>({...clue,cues:clue.cues.map(cue=>({...cue,atMs:600}))})),
          {...row.adaptation!.clues[0]!,key:'retained',text:'independent retained clue'}],
          links:[{...row.adaptation!.links[0]!,clueKeys:['clue','retained']},{block:2,sourceKeys:['excerpt'],clueKeys:['clue'],action:'keep',reason:'explicit evidence'}]},
        adaptationBindings:[...row.adaptationBindings!,{index:1,shotId:tailId}]}))});
    editorProjectStore.open(root,migrationBase);
    const tailBinding={...bindingRequest,operationId:randomUUID(),binding:{...bindingRequest.binding,shotId:tailId,
      occurrenceId:tailOccurrence,targetId:tailLayer}};
    const tailPlan=await wire.rehearsal(bindNative({kind:'plan',request:tailBinding}));
    expect(tailPlan).toMatchObject({ok:true,data:{status:'preview-only'}});
    expect(await wire.rehearsal(bindNative({kind:'confirm',request:tailBinding,expectedProof:tailPlan.data.receipt.proof,confirm:true})))
      .toMatchObject({ok:true,data:{status:'confirmed'}});
    const retainedBinding={...bindingRequest,operationId:randomUUID(),binding:{...bindingRequest.binding,
      clueKey:'retained',targetId:retainedLayer}};
    const retainedPlan=await wire.rehearsal(bindNative({kind:'plan',request:retainedBinding}));
    expect(retainedPlan).toMatchObject({ok:true,data:{status:'preview-only'}});
    expect(await wire.rehearsal(bindNative({kind:'confirm',request:retainedBinding,expectedProof:retainedPlan.data.receipt.proof,confirm:true})))
      .toMatchObject({ok:true,data:{status:'confirmed'}});
    const migrationRequest={sourceId:sourceRecordId,operationId:randomUUID(),removeOccurrence:true,
      review:{...causalQuery.target.causalReview,affectedOccurrenceIds:[tailOccurrence],bindings:[]},
      migration:{bindingOperationId:tailBinding.operationId,target:bindingRequest.binding,atMs:200}};
    const cutPlan=await wire.rehearsal(cutCommand({kind:'plan',request:migrationRequest}));
    expect(cutPlan).toMatchObject({ok:true,data:{status:'preview-only'}});
    const cutApply=cutCommand({kind:'apply',request:migrationRequest,expectedDigest:cutPlan.data.receipt.beforeDigest});
    const beforeMigration=editorProjectStore.getSnapshot();
    expect(await wire.rehearsal({...cutApply,name:'script.causal-cut.verified'})).toMatchObject({ok:false,code:'INVALID_REQUEST'});
    await writeFile(path.join(root,assets[0]!.relativePath),replacement);
    expect(await wire.rehearsal(cutApply)).toMatchObject({ok:false,code:'REVISION_CONFLICT'});
    expect(editorProjectStore.getSnapshot()).toBe(beforeMigration);
    await writeFile(path.join(root,assets[0]!.relativePath),original);
    // The retained cue was omitted from the migration request, but the
    // formal saved binding remains in scope. Corrupt only that distinct PNG.
    await writeFile(path.join(root,assets[2]!.relativePath),replacement);
    expect(await wire.rehearsal(cutApply)).toMatchObject({ok:false,code:'REVISION_CONFLICT'});
    expect(editorProjectStore.getSnapshot()).toBe(beforeMigration);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    await writeFile(path.join(root,assets[2]!.relativePath),third);
    const refuseDuringFinalScope = async (command: unknown, change: () => Promise<void>) => {
      const gate = { queries: 0, change };
      const snapshot = editorProjectStore.getSnapshot();
      const undoCount = editorProjectStore.history.getSnapshot().undoCount;
      const dispatches = cutVerifiedDispatches;
      cutScopeGate = gate;
      try {
        const result = await wire.rehearsal(command);
        expect(gate.queries).toBe(3);
        expect(result).toMatchObject({ok:false,code:'REVISION_CONFLICT'});
        expect(result).not.toHaveProperty('data.mediaFilesChecked');
        expect(cutVerifiedDispatches).toBe(dispatches);
        expect(editorProjectStore.getSnapshot()).toBe(snapshot);
        expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoCount);
      } finally { cutScopeGate = undefined; }
    };
    await refuseDuringFinalScope(cutApply, () => writeFile(path.join(root,assets[2]!.relativePath),replacement));
    await writeFile(path.join(root,assets[2]!.relativePath),third);
    expect(await wire.rehearsal(cutApply)).toMatchObject({ok:true,data:{status:'applied',mediaFilesChecked:true,pictureAssetsChecked:2}});
    expect(editorProjectStore.getSnapshot()!.project.editorialSequences![0]!.occurrences).toHaveLength(1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(3);
    const cutWithdraw=cutCommand({kind:'withdraw',sourceId:sourceRecordId,operationId:migrationRequest.operationId,confirm:true});
    const afterMigration=editorProjectStore.getSnapshot();
    await rm(path.join(root,assets[2]!.relativePath));
    expect(await wire.rehearsal(cutWithdraw)).toMatchObject({ok:false,code:'REVISION_CONFLICT'});
    expect(editorProjectStore.getSnapshot()).toBe(afterMigration);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(3);
    await writeFile(path.join(root,assets[2]!.relativePath),third);
    await refuseDuringFinalScope(cutWithdraw, () => rm(path.join(root,assets[2]!.relativePath)));
    await writeFile(path.join(root,assets[2]!.relativePath),third);
    expect(await wire.rehearsal(cutWithdraw)).toMatchObject({ok:true,data:{status:'withdrawn',mediaFilesChecked:true,pictureAssetsChecked:2}});
    expect(editorProjectStore.getSnapshot()!.project.editorialSequences).toEqual(migrationBase.editorialSequences);

  } finally {
    client.stop();
    wire.stop();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
});

it('restores a saved hundred-candidate screening after a new desktop session without repeating its measured prefix', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-screening-restart-'));
  const root = path.join(dir, 'grid.pandastage'), projects = new ProjectService();
  const created = await projects.create(root, { name: '百版初选' });
  const fixture = buildProject();
  const png = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(180) });
  const assets = await Promise.all(fixture.assets.map(async asset => {
    const relativePath = 'assets/' + asset.relativePath;
    await writeFile(path.join(root, relativePath), png);
    return { ...asset, relativePath, width: 2, height: 2, sha256: createHash('sha256').update(png).digest('hex') };
  }));
  const testAudio = process.env.PANDA_STAGE_REAL_MIX === '1';
  const audioId = randomUUID();
  const wav = testAudio ? await readFile('tests/fixtures/assets/熊猫 声音.wav') : undefined;
  if (wav) await writeFile(path.join(root, 'assets/voice.wav'), wav);
  await projects.save(root, ProjectSchema.parse({ ...fixture, id: created.project.id,
    assets: [...assets, ...(wav ? [{ id: audioId, kind: 'audio', relativePath: 'assets/voice.wav', name: '同期声',
      mimeType: 'audio/wav', durationMs: 250, sha256: createHash('sha256').update(wav).digest('hex') }] : [])],
    shots: fixture.shots.map(shot => shot.id === IDS.shot && wav ? { ...shot, audioClips: [
      { id: randomUUID(), name: '同期声', assetId: audioId, role: 'sfx', startMs: 0, endMs: 250, offsetMs: 0, volume: 1 },
    ] } : shot),
  }));
  let holdRestoreProbe: ((result: DesktopAutomationResult) => Promise<DesktopAutomationResult>) | undefined;
  let liveCalls = 0, rendered = 0;
  let concurrentExport: { setId: string; jobId: string; journalPath: string } | undefined;
  let claimedExportId: string | undefined;
  const raster = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) });
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw Error('expected formal capture'); },
    loadFormal: async request => ({ jobId: request.jobId, acknowledged: true }),
    renderFrame: async request => { rendered++; return { ...request, width: 2, height: 2, pngBytes: Uint8Array.from(raster) }; },
    cancelJob: () => true,
  };
  const reopen = async () => {
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const readLive = (currentRoot: string) => {
      if (currentRoot !== root) return null;
      // The final media pin reads the project after the real durable
      // reservation is written. At that boundary another job owner claims ID.
      if (concurrentExport && !claimedExportId) {
        try {
          const journal = JSON.parse(readFileSync(concurrentExport.journalPath, 'utf8')) as {
            projectId: string; setId: string; jobs: { jobId: string }[];
          };
          if (journal.projectId === created.project.id && journal.setId === concurrentExport.setId &&
              journal.jobs.some(row => row.jobId === concurrentExport!.jobId)) claimedExportId = concurrentExport.jobId;
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
        }
      }
      return { ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId()!, dirty: false };
    };
    const exporter = new ExportService(renderer, new FileSystemService(dir), testAudio ? new FFmpegAdapter({
      ffmpegPath: process.env.PANDA_STAGE_FFMPEG_PATH ?? 'ffmpeg', ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? 'ffprobe',
    }) : undefined);
    const observation = createDesktopFrameObservationJobs(exporter, readLive, dir);
    const wire = await openWire(dir, request => {
      if (request.command.name === 'rehearsal') liveCalls++;
      const result = executeDesktopAutomation(request, () => false);
      if (holdRestoreProbe && request.retainedScreening && !request.activateScreening) {
        const hold = holdRestoreProbe; holdRestoreProbe = undefined;
        return hold(result);
      }
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false,
        navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
      };
      return result;
    }, {
      request: () => { throw Error('Unexpected export request'); },
      inspect: () => { throw Error('Unexpected export inspection'); },
      cache: async () => { throw Error('Unexpected export cache'); },
      has: id => id === claimedExportId, whenCopySettled: () => undefined,
      whenPrepared: () => undefined, whenExportSettled: async () => {},
    }, () => true, readLive, undefined, undefined, observation);
    const stop = wire.stop;
    wire.stop = () => { stop(); observation.cancelActiveCapture(); };
    const snapshot = editorProjectStore.getSnapshot()!;
    const session = { sessionId: wire.sessionId, projectId: snapshot.project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    return { wire, observation, session, revision: snapshot.revision, gui: (action: object) => wire.rehearsal({ name: 'rehearsal', session, action }) };
  };
  let active = await reopen();
  const setId = randomUUID(), receiptId = randomUUID();
  const ranking = { allPrepared: true, maxNewMeasurements: 12,
    geometry: { shotId: IDS.shot, layerId: IDS.layerAsset, frameIndex: 12, target: { x: 0, y: 0 }, scalePx: 100, weight: 1 } };
  try {
    expect(await active.gui({ kind: 'start-batch', planId: setId, expectedRevision: active.revision, goal: '百版独立位移',
      shotIds: [IDS.shot], grid: { version: 1, labelPrefix: '位移', axes: [{ kind: 'layer-root-key', label: '横向',
        shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500, property: 'transform.offsetX',
        values: Array.from({ length: 100 }, (_, i) => 101 + i) }] } })).toMatchObject({ ok: true, data: { total: 100, pending: 100 } });
    const ids: string[] = [];
    for (let offset = 0; offset < 100; offset += 32) {
      const page = await active.gui({ kind: 'batch-status', setId, limit: 32, offset });
      if (!page.ok) throw Error(page.message);
      ids.push(...(page.data.rows as { id: string }[]).map(row => row.id));
    }
    expect(ids).toHaveLength(100);
    for (let offset = 0; offset < ids.length; offset += 8)
      expect(await active.gui({ kind: 'batch-advance', setId, candidateIds: ids.slice(offset, offset + 8), expectedRevision: active.revision }))
        .toMatchObject({ ok: true });
    const retained = await active.gui({ kind: 'batch-shortlist', setId, ranking, retainScreening: { receiptId, expectedRevision: active.revision } });
    expect(retained, JSON.stringify(retained)).toMatchObject({ ok: true, data: { ready: 100, ranking: { measurement: {
      newMeasurements: 12, reusedMeasurements: 0, remainingIds: ids.slice(12),
    } } } });
    const jobId = randomUUID();
    const firstPictures = testAudio ? 4 : 2;
    const nextPictures = testAudio ? 2 : 1;
    const observe = { kind: 'observe', setId, shotId: IDS.shot, jobId, expectedRevision: active.revision,
      candidateIds: ids.slice(0, 2), candidateVersions: ids.slice(0, 2).map(id => ({ id, version: 1 })),
      ...(testAudio ? { continuous: { startFrame: 0, endFrame: 1 } } : { samples: { kind: 'frames', frameIndexes: [12] } }),
      output: { width: 2, height: 2 },
      screening: { receiptId, imageLimit: firstPictures + nextPictures, timeLimitMs: 60_000 } };
    // Invalid frames, duplicate samples and aggregate pixel overflow are
    // preflight errors, not durable unknown jobs or paid budget consumption.
    for (const invalid of [
      { ...observe, continuous: undefined, jobId: randomUUID(), samples: { kind: 'frames', frameIndexes: [999999] } },
      { ...observe, continuous: undefined, jobId: randomUUID(), samples: { kind: 'frames', frameIndexes: [12, 12] } },
      { ...observe, continuous: undefined, jobId: randomUUID(), output: { width: 4096, height: 8192 },
        samples: { kind: 'frames', frameIndexes: Array.from({ length: 12 }, (_, i) => i) } },
    ]) {
      expect(await active.gui(invalid)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
      expect(active.observation.has(invalid.jobId)).toBe(false);
      expect(rendered).toBe(0);
    }
    // A native deterministic rejection after reservation proves no work
    // was admitted, so the same budget still permits the next valid job.
    const rejectedId = randomUUID();
    const nativeRejected = { ...observe, jobId: rejectedId, samples: undefined,
      continuous: { startFrame: 0, endFrame: 0, alignFootContactLayerId: IDS.layerAsset } };
    expect(await active.gui(nativeRejected)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(active.observation.has(rejectedId)).toBe(false);
    expect(await active.gui({ kind: 'batch-screening-observation', receiptId, jobId: rejectedId, expectedRevision: active.revision }))
      .toMatchObject({ ok: true, data: { reservedPictures: 0, acquiredPictures: 0, stopReason: 'ready', jobs: [
        { jobId: rejectedId, status: 'not-admitted', pictures: 0 },
      ] } });
    expect(await active.gui(observe)).toMatchObject({ ok: true });
    await active.observation.whenSettled(jobId);
    // Ordinary capture status is terminal only after the budget proof is
    // settled; it does not invoke the journal reconciliation command.
    const status = await active.wire.observationControl({ operation: 'status', jobId, session: active.session, expectedRevision: active.revision });
    expect(status).toMatchObject({ ok: true, data: { jobId, status: 'completed', screeningSettlement: 'durable',
      candidates: ids.slice(0, 2).map(id => ({ id, version: 1, ...(testAudio ? { completedFrames: 2 } : { retainedFrameCount: 1 }) })) } });
    if (!testAudio) {
      expect(JSON.stringify(status)).not.toContain('frame_000000.png');
      const foreign = await active.wire.observationControl({ operation: 'status', jobId,
        session: { ...active.session, instanceId: active.session.instanceId + 1 }, expectedRevision: active.revision });
      expect(foreign).toMatchObject({ ok: false });
    }
    const renderedBeforeRestart = rendered;
    expect(renderedBeforeRestart).toBeGreaterThan(0);
    // Reusing a native ID is rejected without invoking the old task.
    expect(active.observation.has(jobId)).toBe(true);
    expect(await active.gui(observe)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(rendered).toBe(renderedBeforeRestart);
    // Ordinary closure must not require the author to query the first completed
    // job specifically. Its real native owner must settle before terminal.
    active.wire.stop();
    editorProjectStore.clear();
    active = await reopen();
    const recall = { kind: 'batch-screening-recall', receiptId, expectedRevision: active.revision, verifyResume: true };
    expect(await active.gui({ kind: 'batch-screening-list', shotId: IDS.shot, expectedRevision: active.revision }))
      .toMatchObject({ ok: true, data: { status: 'screening-list', rows: [
        { receiptId, setId, status: 'checkpoint', ready: 100, pending: 0 },
      ] } });
    // Different bytes at the same managed path must not acquire old authorization.
    const media = path.join(root, assets[0]!.relativePath);
    await writeFile(media, encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(13, 24, 255, 255) }));
    expect(await active.gui(recall)).toMatchObject({ ok: true, data: { candidateAvailability: 'not-verified' } });
    await writeFile(media, png);
    // Renderer restoration finished but Main's final pin is not settled.
    // Changing actual bytes here must not publish an orphan set.
    let probeReady!: () => void, completeProbe!: () => void;
    const ready = new Promise<void>(resolve => { probeReady = resolve; });
    holdRestoreProbe = result => new Promise(resolve => {
      completeProbe = () => resolve(result);
      probeReady();
    });
    const pendingRecall = active.gui(recall);
    await ready;
    await writeFile(media, encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(24, 13, 255, 255) }));
    completeProbe();
    expect(await pendingRecall).toMatchObject({ ok: true, data: { candidateAvailability: 'not-verified' } });
    const beforeBlocked = liveCalls;
    for (const action of [
      { kind: 'batch-status', setId },
      { kind: 'batch-shortlist', setId, ranking },
      { kind: 'derive', setId, candidateId: ids[0], variant: { label: '不得派生', operations: [
        { name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset, edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': 5 } } },
      ] } },
      { kind: 'combine', setId, label: '不得合版', picks: [{ candidateId: ids[0], scope: { layerIds: [IDS.layerAsset] } }] },
      { kind: 'preview', setId, candidateId: ids[0], shotId: IDS.shot },
      { kind: 'batch-advance', setId, candidateIds: [ids[0]], expectedRevision: active.revision },
    ]) {
      expect(await active.gui(action)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    }
    expect(liveCalls).toBe(beforeBlocked);
    await writeFile(media, png);
    const resumed = await active.gui(recall);
    expect(resumed, JSON.stringify(resumed)).toMatchObject({ ok: true, data: {
      resumeStatus: 'verified-restored-continuation-candidate', newMeasurements: 0, remainingIds: ids.slice(12), dispatchAuthorized: false,
      observationBudget: { reservedPictures: firstPictures, acquiredPictures: firstPictures, retainedArtifacts: 'not-revalidated', stopReason: 'ready' },
    } });
    expect(rendered).toBe(renderedBeforeRestart);
    expect(active.observation.has(jobId)).toBe(false);
    const evidence = await active.gui({ kind: 'batch-screening-observation', receiptId, jobId, expectedRevision: active.revision });
    expect(evidence, JSON.stringify(evidence)).toMatchObject({
      ok: true, data: { reservedPictures: firstPictures, acquiredPictures: firstPictures, stopReason: 'ready', jobs: [
        { jobId: rejectedId, status: 'not-admitted', pictures: 0 },
        { jobId, status: 'historical-verified-bytes', evidence: { candidates: ids.slice(0, 2).map(id => ({ id, version: 1,
          frames: Array.from({ length: testAudio ? 2 : 1 }, () => ({ sha256: createHash('sha256').update(raster).digest('hex') })),
          ...(testAudio && { sound: { status: 'retained-not-listened', sha256: expect.stringMatching(/^[a-f0-9]{64}$/) } }),
        })) } },
      ] },
    });
    expect(rendered).toBe(renderedBeforeRestart);
    // Only a genuinely unobserved lane may spend the remaining budget.
    const nextId = randomUUID();
    const nextObservation = { ...observe, jobId: nextId, expectedRevision: active.revision,
      candidateIds: [ids[2]], candidateVersions: [{ id: ids[2], version: 1 }] };
    expect(await active.gui(nextObservation)).toMatchObject({ ok: true });
    await active.observation.whenSettled(nextId);
    expect(rendered - renderedBeforeRestart).toBe(nextPictures);
    expect(await active.gui({ kind: 'batch-screening-observation', receiptId, jobId: nextId, expectedRevision: active.revision }))
      .toMatchObject({ ok: true, data: { reservedPictures: firstPictures + nextPictures, acquiredPictures: firstPictures + nextPictures,
        stopReason: 'image-budget', jobs: [{ jobId: rejectedId, status: 'not-admitted' }, { jobId, status: 'historical-verified-bytes' },
          { jobId: nextId, status: 'historical-verified-bytes' }] } });
    const overBudget = randomUUID();
    expect(await active.gui({ ...observe, jobId: overBudget, expectedRevision: active.revision,
      candidateIds: [ids[3]], candidateVersions: [{ id: ids[3], version: 1 }] })).toMatchObject({ ok: false, code: 'UNAVAILABLE',
      screeningAdmission: { jobId: overBudget, status: 'not-admitted' } });
    if (!resumed.ok) throw Error(resumed.message);
    expect(resumed.data.receipt).not.toHaveProperty('checkpoint');
    expect(resumed.data.receipt).not.toHaveProperty('checkpointSession');
    expect(await active.gui({ kind: 'batch-shortlist', setId, ranking: { ...ranking, maxNewMeasurements: 0,
      geometry: { ...ranking.geometry, weight: 2 } } })).toMatchObject({ ok: true, data: { ranking: { measurement: {
      newMeasurements: 0, reusedMeasurements: 12, remainingIds: ids.slice(12),
    } } } });
    expect(await active.gui({ kind: 'batch-shortlist', setId, ranking: { ...ranking, maxMeasurementMs: 0 } }))
      .toMatchObject({ ok: true, data: { ranking: { measurement: {
        newMeasurements: 0, reusedMeasurements: 12, stopReason: 'measurement-time', remainingIds: ids.slice(12),
      } } } });
    expect(await active.gui({ kind: 'batch-shortlist', setId, ranking: { ...ranking, stopAtError: 100_000 } }))
      .toMatchObject({ ok: true, data: { ranking: { measurement: {
        newMeasurements: 0, reusedMeasurements: 12, stopReason: 'sufficient-benefit', remainingIds: ids.slice(12),
      } } } });
    // The offsets grow monotonically. Even after restarting, eleven scored
    // alternatives failed to improve on the first one. Do not buy a new sample.
    const stalledReceipt = randomUUID();
    expect(await active.gui({ kind: 'batch-shortlist', setId, ranking: { ...ranking, stopAfterNoImprovement: 11 },
      retainScreening: { receiptId: stalledReceipt, expectedRevision: active.revision } }))
      .toMatchObject({ ok: true, data: { ranking: { measurement: {
        newMeasurements: 0, reusedMeasurements: 12, stopReason: 'no-improvement', remainingIds: ids.slice(12),
      } } } });
    expect(await active.gui({ kind: 'batch-screening-recall', receiptId: stalledReceipt, expectedRevision: active.revision }))
      .toMatchObject({ ok: true, data: { receipt: { ranking: { stopAfterNoImprovement: 11 },
        measurement: { stopReason: 'no-improvement', remainingIds: ids.slice(12) } } } });
    const nextReceipt = randomUUID();
    expect(await active.gui({ kind: 'batch-shortlist', setId, ranking,
      retainScreening: { receiptId: nextReceipt, expectedRevision: active.revision } })).toMatchObject({ ok: true, data: {
      ranking: { measurement: { newMeasurements: 12, reusedMeasurements: 12, remainingIds: ids.slice(24) } },
    } });
    expect(editorProjectStore.getSnapshot()?.revision).toBe(active.revision);
    const newer = await active.gui({ kind: 'batch-screening-recall', receiptId: nextReceipt, expectedRevision: active.revision });
    if (!newer.ok) throw Error(newer.message);
    expect(await active.gui({ kind: 'batch-screening-discard', receiptId: nextReceipt, expectedRevision: active.revision,
      requestDigest: (newer.data.receipt as { requestDigest: string }).requestDigest })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    // A newer settled checkpoint owns the cursor; an old receipt cannot roll it back.
    active.wire.stop();
    editorProjectStore.clear();
    active = await reopen();
    expect(await active.gui({ ...recall, expectedRevision: active.revision })).toMatchObject({ ok: true, data: {
      candidateAvailability: 'not-verified',
    } });
    expect(await active.gui({ ...recall, receiptId: nextReceipt, expectedRevision: active.revision })).toMatchObject({ ok: true, data: {
      resumeStatus: 'verified-restored-continuation-candidate', remainingIds: ids.slice(24), newMeasurements: 0,
    } });
    const { createRehearsalDraftStore } = await import('../../src/main/ipc/desktop-automation-rehearsal-drafts');
    const persisted = createRehearsalDraftStore(dir);
    const newerRecord = await persisted.readScreening(created.project.id, root, nextReceipt);
    expect(await persisted.claimScreening(created.project.id, root, {
      receiptId: randomUUID(), projectId: created.project.id, setId, sourceRevision: active.revision,
      baseline: newerRecord.baseline, requestDigest: 'a'.repeat(64), status: 'outcome-unknown',
    })).toBe(true);
    expect(await active.gui({ ...recall, receiptId: nextReceipt, expectedRevision: active.revision })).toMatchObject({ ok: true, data: {
      candidateAvailability: 'not-verified',
    } });
    // A separate genuine screening plan acquires the public job ID, then
    // a simulated concurrent export wins during the awaited final media pin.
    const collisionSet = randomUUID(), collisionReceipt = randomUUID(), collisionJob = randomUUID();
    expect(await active.gui({ kind: 'start-batch', planId: collisionSet, expectedRevision: active.revision,
      goal: '并发预约', shotIds: [IDS.shot], grid: { version: 1, labelPrefix: '位移', axes: [{ kind: 'layer-root-key',
        label: '横向', shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500, property: 'transform.offsetX', values: [301, 302] }] } }))
      .toMatchObject({ ok: true });
    const collisionPage = await active.gui({ kind: 'batch-status', setId: collisionSet });
    if (!collisionPage.ok) throw Error(collisionPage.message);
    const collisionIds = (collisionPage.data.rows as { id: string }[]).map(row => row.id);
    expect(await active.gui({ kind: 'batch-advance', setId: collisionSet, candidateIds: collisionIds, expectedRevision: active.revision }))
      .toMatchObject({ ok: true });
    expect(await active.gui({ kind: 'batch-shortlist', setId: collisionSet, ranking, retainScreening: {
      receiptId: collisionReceipt, expectedRevision: active.revision,
    } })).toMatchObject({ ok: true });
    // Resolve the actual recovery owner's directory using its settled
    // receipt. Hashing realpathSync(root) guessed the file location and can
    // differ from the asynchronous realpath used by the owner on Windows.
    const draftDirectory = path.join(dir, 'rehearsal-drafts');
    const receiptDirectories = (await Promise.all((await readdir(draftDirectory, { withFileTypes: true }))
      .filter(entry => entry.isDirectory()).map(async entry => {
        const directory = path.join(draftDirectory, entry.name);
        return (await readdir(directory)).includes('screening-' + collisionReceipt + '.json') ? directory : undefined;
      }))).filter((directory): directory is string => directory !== undefined);
    expect(receiptDirectories).toHaveLength(1);
    expect(JSON.parse(await readFile(path.join(receiptDirectories[0]!, 'screening-' + collisionReceipt + '.json'), 'utf8')))
      .toMatchObject({ projectId: created.project.id, receiptId: collisionReceipt, setId: collisionSet });
    const journalPath = path.join(receiptDirectories[0]!, 'screening-observation-' + collisionSet + '.json');
    const collision = { ...observe, setId: collisionSet, jobId: collisionJob, expectedRevision: active.revision,
      candidateIds: collisionIds, candidateVersions: collisionIds.map(id => ({ id, version: 1 })),
      screening: { ...observe.screening, receiptId: collisionReceipt } };
    const beforeCollision = rendered;
    // A job already owned by export must not reach native observation or
    // create a durable reservation at all.
    const synchronousCollision = randomUUID();
    claimedExportId = synchronousCollision;
    expect(await active.gui({ ...collision, jobId: synchronousCollision })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(active.observation.has(synchronousCollision)).toBe(false);
    expect(rendered).toBe(beforeCollision);
    expect(await persisted.readScreeningObservations(created.project.id, root, collisionSet)).toBeUndefined();
    claimedExportId = undefined;
    concurrentExport = { setId: collisionSet, jobId: collisionJob, journalPath };
    const collisionResult = await active.gui(collision);
    expect(claimedExportId, 'the competing export must actually claim the ID after durable reservation').toBe(collisionJob);
    expect(collisionResult).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    // The durable reservation exists at the exact race boundary and remains
    // unknown. It was not confused with export or a new native observation.
    expect(await persisted.readScreeningObservations(created.project.id, root, collisionSet)).toMatchObject({
      jobs: [{ jobId: collisionJob }],
    });
    expect(active.observation.has(collisionJob)).toBe(false);
    expect(rendered).toBe(beforeCollision);
    concurrentExport = undefined;
    claimedExportId = undefined;
    expect(await active.gui(collision)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(await active.gui({ ...collision, jobId: randomUUID() })).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(await active.gui({ kind: 'batch-screening-observation', receiptId: collisionReceipt, jobId: collisionJob,
      expectedRevision: active.revision })).toMatchObject({ ok: true, data: { stopReason: 'outcome-unknown', acquiredPictures: 0 } });
    expect(rendered).toBe(beforeCollision);
  } finally {
    active.wire.stop(); editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['unrelated-edit', 'source-changed', 'corrupt-artifact', 'retry-history'] as const)(
  'settles the exact historical screening capture during %s without making it current', async mode => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-screening-historical-'));
    const root = path.join(dir, 'grid.pandastage'), projects = new ProjectService();
    const created = await projects.create(root, { name: '原初选' });
    const fixture = buildProject();
    const png = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(180) });
    const assets = await Promise.all(fixture.assets.map(async asset => {
      const relativePath = 'assets/' + asset.relativePath;
      await writeFile(path.join(root, relativePath), png);
      return { ...asset, relativePath, width: 2, height: 2, sha256: createHash('sha256').update(png).digest('hex') };
    }));
    await projects.save(root, ProjectSchema.parse({ ...fixture, id: created.project.id, assets }));
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const initial = editorProjectStore.getSnapshot()!, revision = initial.revision;
    const readLive = (currentRoot: string) => currentRoot === root ? {
      ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId()!,
    } : null;
    let rendered = 0;
    const renderer: FrameRenderer = {
      loadProbe: async () => { throw Error('expected formal capture'); },
      loadFormal: async request => ({ jobId: request.jobId, acknowledged: true }),
      renderFrame: async request => { rendered++; return { ...request, width: 2, height: 2, pngBytes: Uint8Array.from(png) }; },
      cancelJob: () => true,
    };
    const observation = createDesktopFrameObservationJobs(new ExportService(renderer, new FileSystemService(dir)), readLive, dir);
    let entered!: () => void, release!: () => void;
    const settling = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = observation.requestRehearsal;
    let attempts = 0;
    // Hold the actual native evidence reader at the Main settlement seam,
    // after real capture and before Main publishes the durable terminal CAS.
    // This intentionally uses no timers to manufacture the interleaving.
    observation.requestRehearsal = (...args) => {
      const settle = args[5];
      if (settle) args[5] = async read => {
        if (mode === 'retry-history' && attempts++ === 0) {
          entered();
          await gate;
          return false;
        }
        return settle(async scope => {
          if (mode === 'corrupt-artifact') {
            entered();
            await gate;
            return read(scope);
          }
          const evidence = await read(scope);
          entered();
          await gate;
          return evidence;
        });
      };
      return original(...args);
    };
    const wire = await openWire(dir, request => {
      const result = executeDesktopAutomation(request, () => false);
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: editorProjectStore.getSnapshot()!.dirty, paused: false, busy: false, navigationBlocked: false,
        lifecycleAvailable: true, visualAvailable: true,
      };
      return result;
    }, undefined, () => true, readLive, undefined, undefined, observation);
    const session = { sessionId: wire.sessionId, projectId: initial.project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const gui = (action: object) => wire.rehearsal({ name: 'rehearsal', session, action });
    const setId = randomUUID(), receiptId = randomUUID(), jobId = randomUUID();
    try {
      expect(await gui({ kind: 'start-batch', planId: setId, expectedRevision: revision, goal: '原历史取图',
        shotIds: [IDS.shot], grid: { version: 1, labelPrefix: '位移', axes: [{ kind: 'layer-root-key', label: '横向',
          shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500, property: 'transform.offsetX', values: [10, 20] }] } }))
        .toMatchObject({ ok: true });
      const page = await gui({ kind: 'batch-status', setId });
      if (!page.ok) throw Error(page.message);
      const ids = (page.data.rows as { id: string }[]).map(row => row.id);
      expect(await gui({ kind: 'batch-advance', setId, expectedRevision: revision, candidateIds: ids }))
        .toMatchObject({ ok: true, data: { ready: 2 } });
      const shortlist = await gui({ kind: 'batch-shortlist', setId, ranking: { allPrepared: true, maxNewMeasurements: 12,
        geometry: { shotId: IDS.shot, layerId: IDS.layerAsset, frameIndex: 12, target: { x: 0, y: 0 }, scalePx: 100, weight: 1 } },
        retainScreening: { receiptId, expectedRevision: revision } });
      expect(shortlist).toMatchObject({ ok: true, data: { restartCheckpoint: 'retained' } });
      const observe = { kind: 'observe', setId, shotId: IDS.shot, jobId, expectedRevision: revision,
        candidateIds: [ids[0]], candidateVersions: [{ id: ids[0], version: 1 }],
        samples: { kind: 'frames', frameIndexes: [12] }, output: { width: 2, height: 2 },
        screening: { receiptId, imageLimit: 2, timeLimitMs: 60_000 } };
      expect(await gui(observe)).toMatchObject({ ok: true });
      await settling;
      expect(rendered).toBe(1);
      if (mode === 'corrupt-artifact') {
        const native = observation.inspect({ name: 'job.status', jobId });
        if (!native.ok) throw Error(native.message);
        const captured = (native.data.candidates as { frames?: { path: string }[] }[])[0]!.frames?.[0]?.path;
        expect(captured).toBeTruthy();
        await writeFile(captured!, 'changed captured bytes');
      } else {
        if (mode === 'source-changed') {
          const originalAsset = assets.find(asset => asset.id === IDS.assetBg)!;
          await writeFile(path.join(root, originalAsset.relativePath), 'changed managed bytes');
        }
        const edited = { ...initial.project, name: '无关新名字' };
        editorProjectStore.updateProject(edited, '无关工程改名');
      }
      release();
      await observation.whenSettled(jobId);
      const now = editorProjectStore.getSnapshot()!;
      if (mode === 'retry-history') expect(await observation.waitForScreeningSettlement()).toBe(false);
      const history = { kind: 'batch-screening-observation', receiptId, jobId, expectedRevision: now.revision };
      const result = await gui(history);
      if (mode === 'corrupt-artifact') {
        expect(result).toMatchObject({ ok: true, data: { reservedPictures: 1, acquiredPictures: 0, stopReason: 'outcome-unknown',
          jobs: [{ jobId, status: 'outcome-unknown' }] } });
        expect(await observation.waitForScreeningSettlement()).toBe(false);
      } else {
        expect(now.revision).not.toBe(revision);
        expect(now.project.name).toBe('无关新名字');
        expect(result).toMatchObject({ ok: true, data: { reservedPictures: 1, acquiredPictures: 1, stopReason: 'ready',
          jobs: [{ jobId, status: 'historical-verified-bytes', evidence: { status: 'completed',
            candidates: [{ id: ids[0], version: 1, frames: [{ sha256: createHash('sha256').update(png).digest('hex') }] }] } }] } });
        expect(await gui(history)).toEqual(result);
        expect(await observation.waitForScreeningSettlement()).toBe(true);
        expect(await wire.observationControl({ operation: 'status', jobId, session, expectedRevision: now.revision }))
          .toMatchObject({ ok: false });
        expect(await gui({ kind: 'batch-screening-recall', receiptId, expectedRevision: now.revision, verifyResume: true }))
          .toMatchObject({ ok: true, data: { evidenceScope: 'historical-registration-only',
            candidateAvailability: 'not-verified', resumeStatus: 'requires-live-plan-and-evidence-revalidation' } });
        expect(await gui({ ...observe, jobId: randomUUID(), expectedRevision: now.revision })).toMatchObject({ ok: false });
      }
      expect(await gui({ ...observe, expectedRevision: now.revision })).toMatchObject({ ok: false });
      expect(rendered).toBe(1);
    } finally {
      release(); wire.stop(); observation.cancelActiveCapture(); editorProjectStore.clear();
      await rm(dir, { recursive: true, force: true });
    }
  });

it('projects partially overlapping retained shortlists onto only genuinely unobserved candidates', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-screening-overlap-'));
  const root = path.join(dir, 'grid.pandastage'), projects = new ProjectService();
  const created = await projects.create(root, { name: '重叠初选' });
  const fixture = buildProject();
  const png = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(180) });
  const assets = await Promise.all(fixture.assets.map(async asset => {
    const relativePath = 'assets/' + asset.relativePath;
    await writeFile(path.join(root, relativePath), png);
    return { ...asset, relativePath, width: 2, height: 2, sha256: createHash('sha256').update(png).digest('hex') };
  }));
  await projects.save(root, ProjectSchema.parse({ ...fixture, id: created.project.id, assets }));
  editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
  const initial = editorProjectStore.getSnapshot()!, revision = initial.revision;
  const readLive = (currentRoot: string) => currentRoot === root ? {
    ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId()!, dirty: false,
  } : null;
  let rendered = 0;
  const outputs = new Map<string, { width: number; height: number }>();
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw Error('expected formal capture'); },
    loadFormal: async request => {
      const { width, height } = request.renderSettings!;
      outputs.set(request.jobId, { width, height });
      return { jobId: request.jobId, acknowledged: true };
    },
    renderFrame: async request => {
      rendered++;
      const { width, height } = outputs.get(request.jobId)!;
      return { ...request, width, height, pngBytes: new Uint8Array(encodeRgbaPng({ width, height, data: new Uint8Array(width * height * 4).fill(180) })) };
    },
    cancelJob: () => true,
  };
  const observation = createDesktopFrameObservationJobs(new ExportService(renderer, new FileSystemService(dir)), readLive, dir);
  const wire = await openWire(dir, request => {
    const result = executeDesktopAutomation(request, () => false);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false,
      lifecycleAvailable: true, visualAvailable: true,
    };
    return result;
  }, undefined, () => true, readLive, undefined, undefined, observation);
  const session = { sessionId: wire.sessionId, projectId: initial.project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const gui = (action: object) => wire.rehearsal({ name: 'rehearsal', session, action });
  const setId = randomUUID();
  const rank = (target: number, receiptId: string, maxNewMeasurements: number, neighbors = false) => gui({
    kind: 'batch-shortlist', setId, limit: 5, ranking: { allPrepared: true, maxNewMeasurements, ...(neighbors && { observationNeighbors: true }),
      geometry: { shotId: IDS.shot, layerId: IDS.layerAsset, frameIndex: 12, target: { x: target, y: 600 }, scalePx: 100, weight: 1 } },
    retainScreening: { receiptId, expectedRevision: revision },
  });
  const capture = (action: object, receiptId: string, jobId: string) => gui({
    ...action, jobId, screening: { receiptId, imageLimit: 12, timeLimitMs: 60_000 },
  });
  try {
    expect(await gui({ kind: 'start-batch', planId: setId, expectedRevision: revision, goal: '七版重叠初选',
      shotIds: [IDS.shot], grid: { version: 1, labelPrefix: '位移', axes: [{ kind: 'layer-root-key', label: '横向',
        shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500, property: 'transform.offsetX',
        values: [10, 20, 30, 40, 50, 60, 70] }] } })).toMatchObject({ ok: true });
    const page = await gui({ kind: 'batch-status', setId });
    if (!page.ok) throw Error(page.message);
    const ids = (page.data.rows as { id: string }[]).map(row => row.id);
    expect(await gui({ kind: 'batch-advance', setId, expectedRevision: revision, candidateIds: ids })).toMatchObject({ ok: true, data: { ready: 7 } });
    const firstReceipt = randomUUID(), first = await rank(520, firstReceipt, 12);
    if (!first.ok) throw Error(first.message);
    type Proposal = { nextKeyframe?: { maximumPictures: number; action: { candidateIds: string[]; candidateVersions: { id: string; version: number }[] } };
      stages: { observation: { pixelCheckedIds: string[]; audioListenedIds: string[] } } };
    const proposalOf = (data: Record<string, unknown>) => (data.ranking as { observationProposal: Proposal }).observationProposal;
    const firstProposal = proposalOf(first.data).nextKeyframe!;
    expect(new Set(firstProposal.action.candidateIds)).toEqual(new Set(ids.slice(0, 5)));
    const firstJob = randomUUID();
    expect(await capture(firstProposal.action, firstReceipt, firstJob)).toMatchObject({ ok: true });
    await observation.whenSettled(firstJob);
    expect(rendered).toBe(5);
    const firstEvidence = await gui({ kind: 'batch-screening-observation', receiptId: firstReceipt, jobId: firstJob, expectedRevision: revision });
    expect(firstEvidence).toMatchObject({ ok: true, data: { reservedPictures: 5, acquiredPictures: 5 } });
    const secondReceipt = randomUUID(), second = await rank(570, secondReceipt, 0);
    if (!second.ok) throw Error(second.message);
    const secondProposal = proposalOf(second.data);
    expect(new Set((second.data.recommendations as { id: string }[]).map(row => row.id))).toEqual(new Set(ids.slice(2)));
    expect(new Set(secondProposal.stages.observation.pixelCheckedIds)).toEqual(new Set(ids.slice(2, 5)));
    expect(secondProposal.stages.observation.audioListenedIds).toEqual([]);
    expect(new Set(secondProposal.nextKeyframe!.action.candidateIds)).toEqual(new Set(ids.slice(5)));
    expect(secondProposal.nextKeyframe!.maximumPictures).toBe(2);
    expect(rendered).toBe(5);
    // A stale unfiltered mixed request must fail before reserving or drawing.
    expect(await capture({ ...secondProposal.nextKeyframe!.action, candidateIds: ids.slice(2),
      candidateVersions: ids.slice(2).map(id => ({ id, version: 1 })) }, secondReceipt, randomUUID()))
      .toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(rendered).toBe(5);
    const secondJob = randomUUID();
    expect(await capture(secondProposal.nextKeyframe!.action, secondReceipt, secondJob)).toMatchObject({ ok: true });
    await observation.whenSettled(secondJob);
    const settled = await gui({ kind: 'batch-screening-observation', receiptId: secondReceipt, jobId: secondJob, expectedRevision: revision });
    expect(settled).toMatchObject({ ok: true, data: { reservedPictures: 7, acquiredPictures: 7, stopReason: 'ready', jobs: [
      { jobId: firstJob, pictures: 5 }, { jobId: secondJob, pictures: 2 },
    ] } });
    expect(rendered).toBe(7);
    const thirdReceipt = randomUUID(), third = await rank(570, thirdReceipt, 0);
    if (!third.ok) throw Error(third.message);
    expect(proposalOf(third.data)).not.toHaveProperty('nextKeyframe');
    expect(new Set(proposalOf(third.data).stages.observation.pixelCheckedIds)).toEqual(new Set(ids.slice(2)));
    expect(rendered).toBe(7);
    // Paid small output must not be confused with this exact default output.
    const differentJob = randomUUID();
    const differentlySized = { ...secondProposal.nextKeyframe!.action, output: { width: 2, height: 2 } };
    expect(await capture(differentlySized, thirdReceipt, differentJob)).toMatchObject({ ok: true });
    await observation.whenSettled(differentJob);
    expect(rendered).toBe(9);
    expect(await capture(differentlySized, thirdReceipt, randomUUID())).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(rendered).toBe(9);
    const fourthReceipt = randomUUID(), fourth = await rank(570, fourthReceipt, 0, true);
    if (!fourth.ok) throw Error(fourth.message);
    const fourthProposal = proposalOf(fourth.data);
    expect(fourthProposal.stages.observation).toMatchObject({ pixelCheckedIds: [], pixelPartialIds: expect.arrayContaining(ids.slice(2)), pixelMissingIds: [] });
    expect(fourthProposal.nextKeyframe!.action).toMatchObject({ samples: { kind: 'frames', frameIndexes: [11, 13] } });
    expect(fourthProposal.nextKeyframe!.maximumPictures).toBe(2);
    const fourthJob = randomUUID();
    expect(await capture(fourthProposal.nextKeyframe!.action, fourthReceipt, fourthJob)).toMatchObject({ ok: true });
    await observation.whenSettled(fourthJob);
    expect(rendered).toBe(11);
    const fifthReceipt = randomUUID(), fifth = await rank(570, fifthReceipt, 0, true);
    if (!fifth.ok) throw Error(fifth.message);
    const fifthProposal = proposalOf(fifth.data);
    expect(fifthProposal.stages.observation).toMatchObject({ pixelCheckedIds: fourthProposal.nextKeyframe!.action.candidateIds });
    expect(fifthProposal.nextKeyframe!.maximumPictures).toBe(1);
    expect(fifthProposal.nextKeyframe!.action).toMatchObject({ samples: { kind: 'frames', frameIndexes: [11] } });
    expect(editorProjectStore.getSnapshot()).toBe(initial);
  } finally {
    wire.stop(); observation.cancelActiveCapture(); editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['rerank', 'capacity'])('preserves paid screening through exact archival, %s', async scenario => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-screening-history-'));
  const root = path.join(dir, 'grid.pandastage'), projects = new ProjectService();
  const created = await projects.create(root, { name: '初选历史' });
  const fixture = buildProject();
  const png = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(180) });
  const assets = await Promise.all(fixture.assets.map(async asset => {
    const relativePath = 'assets/' + asset.relativePath;
    await writeFile(path.join(root, relativePath), png);
    return { ...asset, relativePath, width: 2, height: 2, sha256: createHash('sha256').update(png).digest('hex') };
  }));
  await projects.save(root, ProjectSchema.parse({ ...fixture, id: created.project.id, assets }));
  let rendered = 0;
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw Error('expected formal capture'); },
    loadFormal: async request => ({ jobId: request.jobId, acknowledged: true }),
    renderFrame: async request => { rendered++; return { ...request, width: 2, height: 2, pngBytes: Uint8Array.from(png) }; },
    cancelJob: () => true,
  };
  const reopen = async () => {
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const readLive = (currentRoot: string) => currentRoot === root ? {
      ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId()!, dirty: false,
    } : null;
    const observation = createDesktopFrameObservationJobs(new ExportService(renderer, new FileSystemService(dir)), readLive, dir);
    const wire = await openWire(dir, request => {
      const result = executeDesktopAutomation(request, () => false);
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false,
        lifecycleAvailable: true, visualAvailable: true,
      };
      return result;
    }, undefined, () => true, readLive, undefined, undefined, observation);
    const stop = wire.stop;
    wire.stop = () => { stop(); observation.cancelActiveCapture(); };
    const snapshot = editorProjectStore.getSnapshot()!;
    const session = { sessionId: wire.sessionId, projectId: snapshot.project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    return { wire, observation, revision: snapshot.revision, gui: (action: object) => wire.rehearsal({ name: 'rehearsal', session, action }) };
  };
  let active = await reopen();
  const setId = randomUUID(), receiptId = randomUUID();
  const ranking = { allPrepared: true, maxNewMeasurements: 4,
    geometry: { shotId: IDS.shot, layerId: IDS.layerAsset, frameIndex: 12, target: { x: 0, y: 0 }, scalePx: 100, weight: 1 } };
  const { createRehearsalDraftStore } = await import('../../src/main/ipc/desktop-automation-rehearsal-drafts');
  const persisted = createRehearsalDraftStore(dir);
  try {
    expect(await active.gui({ kind: 'start-batch', planId: setId, expectedRevision: active.revision, goal: '保留历史',
      shotIds: [IDS.shot], grid: { version: 1, labelPrefix: '位移', axes: [{ kind: 'layer-root-key', label: '横向',
        shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500, property: 'transform.offsetX', values: [101, 102, 103, 104] }] } })).toMatchObject({ ok: true });
    const page = await active.gui({ kind: 'batch-status', setId });
    if (!page.ok) throw Error(page.message);
    const ids = (page.data.rows as { id: string }[]).map(row => row.id);
    expect(await active.gui({ kind: 'batch-advance', setId, candidateIds: ids, expectedRevision: active.revision })).toMatchObject({ ok: true });
    const shortlist = (id: string, weight: number, maxNewMeasurements: number) => active.gui({
      kind: 'batch-shortlist', setId, ranking: { ...ranking, maxNewMeasurements, geometry: { ...ranking.geometry, weight } },
      retainScreening: { receiptId: id, expectedRevision: active.revision },
    });
    expect(await shortlist(receiptId, 1, 4)).toMatchObject({ ok: true, data: { restartCheckpoint: 'retained' } });
    const observe = (id: string, candidateId: string, jobId: string) => active.gui({
      kind: 'observe', setId, shotId: IDS.shot, jobId, expectedRevision: active.revision,
      candidateIds: [candidateId], candidateVersions: [{ id: candidateId, version: 1 }],
      samples: { kind: 'frames', frameIndexes: [12] }, output: { width: 2, height: 2 },
      screening: { receiptId: id, imageLimit: 3, timeLimitMs: 60_000 },
    });
    const firstJob = randomUUID();
    expect(await observe(receiptId, ids[0]!, firstJob)).toMatchObject({ ok: true });
    await active.observation.whenSettled(firstJob);
    expect(await active.gui({ kind: 'batch-screening-observation', receiptId, jobId: firstJob, expectedRevision: active.revision }))
      .toMatchObject({ ok: true, data: { reservedPictures: 1, acquiredPictures: 1 } });
    const original = await persisted.readScreening(created.project.id, root, receiptId);
    const originalBudget = await persisted.readScreeningObservations(created.project.id, root, setId);
    if (scenario === 'capacity') {
      if ('status' in original) throw Error('Expected retained receipt');
      expect(await active.gui({ kind: 'batch-screening-discard', receiptId, expectedRevision: active.revision,
        requestDigest: original.requestDigest, archiveOnly: true })).toMatchObject({ ok: true, data: { status: 'screening-archived' } });
      if (!originalBudget) throw Error('Expected paid observation journal');
      const [ownerFolder] = await readdir(path.join(dir, 'rehearsal-drafts'));
      const ownerDir = path.join(dir, 'rehearsal-drafts', ownerFolder!);
      // Seed previously settled independent plans using the actual persisted
      // shape; the capacity transaction and retry use the real Main IPC path.
      // Earlier retained receipts may still occupy active receipt slots;
      // archive extra settled fixture receipts independently of observation slots.
      const liveRoom = 24 - (await readdir(ownerDir)).filter(name => /^screening-[a-f0-9-]{36}\.json$/u.test(name)).length;
      const archivedFixtures: { record: typeof original }[] = [];
      const otherPlans = await Promise.all(Array.from({ length: 24 }, async (_, index) => {
        const receipt = { ...original, setId: randomUUID(), receiptId: randomUUID(), generation: 1 };
        const journal = { ...originalBudget, setId: receipt.setId, jobs: originalBudget.jobs.map(job => ({
          ...job, jobId: randomUUID(), receiptId: receipt.receiptId,
        })) };
        if (index < liveRoom) await writeFile(path.join(ownerDir, 'screening-' + receipt.receiptId + '.json'), JSON.stringify(receipt), { flag: 'wx' });
        else archivedFixtures.push({ record: receipt });
        await writeFile(path.join(ownerDir, 'screening-observation-' + receipt.setId + '.json'), JSON.stringify(journal), { flag: 'wx' });
        return receipt;
      }));
      const { gzipSync, gunzipSync } = await import('node:zlib');
      const historyPath = path.join(ownerDir, 'screening-history.json.gz');
      const history = JSON.parse(gunzipSync(await readFile(historyPath)).toString('utf8')) as unknown[];
      await writeFile(historyPath, gzipSync(JSON.stringify([...history, ...archivedFixtures])));
      const rejectedJob = randomUUID();
      expect(await observe(receiptId, ids[1]!, rejectedJob)).toMatchObject({ ok: false, code: 'UNAVAILABLE',
        screeningAdmission: { jobId: rejectedJob, status: 'not-admitted' } });
      expect(await persisted.readScreeningObservations(created.project.id, root, setId)).toEqual(originalBudget);
      expect(await active.gui({ kind: 'batch-screening-observation', receiptId: receiptId, jobId: rejectedJob,
        expectedRevision: active.revision })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
      expect(await active.gui({ kind: 'batch-screening-discard', receiptId: otherPlans[0]!.receiptId,
        requestDigest: otherPlans[0]!.requestDigest, archiveOnly: true, expectedRevision: active.revision }))
        .toMatchObject({ ok: true, data: { status: 'screening-archived' } });
      const resumedJob = randomUUID();
      expect(await observe(receiptId, ids[1]!, resumedJob)).toMatchObject({ ok: true });
      await active.observation.whenSettled(resumedJob);
      expect(await active.gui({ kind: 'batch-screening-observation', receiptId: receiptId, jobId: resumedJob,
        expectedRevision: active.revision })).toMatchObject({ ok: true, data: { reservedPictures: 2, acquiredPictures: 2,
          jobs: [{ jobId: firstJob }, { jobId: resumedJob }] } });
      return;
    }
    const before = rendered;
    let latest = receiptId;
    // 25 weight-only reranks must not create 25 full checkpoint files.
    for (let i = 0; i < 25; i++) {
      latest = randomUUID();
      expect(await shortlist(latest, 2 + i, 0)).toMatchObject({ ok: true, data: {
        screeningReceiptId: latest, restartCheckpoint: 'retained',
        ranking: { measurement: { newMeasurements: 0, reusedMeasurements: 4 } },
      } });
    }
    const directory = path.join(dir, 'rehearsal-drafts');
    const folders = await readdir(directory);
    expect(folders).toHaveLength(1);
    const names = await readdir(path.join(directory, folders[0]!));
    const liveReceipts = names.filter(name => /^screening-[a-f0-9-]{36}\.json$/u.test(name));
    expect(liveReceipts).toContain('screening-' + latest + '.json');
    expect(liveReceipts.length).toBeLessThan(8);
    expect(liveReceipts).not.toContain('screening-' + receiptId + '.json');
    expect(await persisted.readScreening(created.project.id, root, receiptId)).toEqual(original);
    expect(await persisted.readScreeningObservations(created.project.id, root, setId)).toEqual(originalBudget);
    expect(await shortlist(receiptId, 99, 0)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    const oldRecall = { kind: 'batch-screening-recall', receiptId, expectedRevision: active.revision, verifyResume: true };
    expect(await active.gui(oldRecall)).toMatchObject({ ok: true, data: { candidateAvailability: 'not-verified' } });
    expect(rendered).toBe(before);
    // A process interruption after archive publication can leave an exact
    // duplicate full file. It neither invalidates history nor rolls back.
    await writeFile(path.join(directory, folders[0]!, 'screening-' + receiptId + '.json'), JSON.stringify(original), { flag: 'wx' });
    active.wire.stop(); editorProjectStore.clear();
    active = await reopen();
    expect(await active.gui({ ...oldRecall, expectedRevision: active.revision })).toMatchObject({ ok: true, data: {
      candidateAvailability: 'not-verified', receipt: { receiptId },
    } });
    expect(await active.gui({ ...oldRecall, receiptId: latest, expectedRevision: active.revision })).toMatchObject({ ok: true, data: {
      resumeStatus: 'verified-restored-continuation-candidate', newMeasurements: 0,
      observationBudget: { reservedPictures: 1, acquiredPictures: 1, stopReason: 'ready' },
    } });
    const continuation = randomUUID();
    expect(await shortlist(continuation, 26, 0)).toMatchObject({ ok: true, data: { restartCheckpoint: 'retained' } });
    expect(await readdir(path.join(directory, folders[0]!))).not.toContain('screening-' + receiptId + '.json');
    expect(await observe(continuation, ids[0]!, randomUUID())).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    const nextJob = randomUUID();
    expect(await observe(continuation, ids[1]!, nextJob)).toMatchObject({ ok: true });
    await active.observation.whenSettled(nextJob);
    expect(await active.gui({ kind: 'batch-screening-observation', receiptId: continuation, jobId: nextJob, expectedRevision: active.revision }))
      .toMatchObject({ ok: true, data: { reservedPictures: 2, acquiredPictures: 2, jobs: [{ jobId: firstJob }, { jobId: nextJob }] } });
    expect(rendered).toBe(before + 1);
    const last = await persisted.readScreening(created.project.id, root, continuation);
    if ('status' in last) throw Error('Expected current retained plan');
    const budgetAfter = await persisted.readScreeningObservations(created.project.id, root, setId);
    expect(await active.gui({ kind: 'batch-screening-discard', receiptId: continuation, expectedRevision: active.revision,
      requestDigest: last.requestDigest, archiveOnly: true })).toMatchObject({ ok: true, data: { status: 'screening-archived' } });
    expect(await persisted.readScreening(created.project.id, root, continuation)).toEqual(last);
    expect(await persisted.isLatestScreening(created.project.id, root, last)).toBe(true);
    expect(await persisted.readScreeningObservations(created.project.id, root, setId)).toEqual(budgetAfter);
    expect(await active.gui({ ...oldRecall, receiptId: continuation, expectedRevision: active.revision }))
      .toMatchObject({ ok: true, data: { candidateAvailability: 'verified-current-grid' } });

  } finally {
    active.wire.stop(); editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each([false, true])('archives an occurrence-key acceptance that settles after its CLI connection closes, without replay (proposed ID already retained: %s)', async (proposedIdRetained) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-occurrence-accept-'));
  const root = path.join(dir, 'episode.pandastage');
  const projects = new ProjectService();
  const created = await projects.create(root, { name: '出场返工' });
  const fixture = buildProject();
  const plate = await readFile('tests/fixtures/assets/熊猫 图片.png');
  const sound = await readFile('tests/fixtures/assets/熊猫 声音.wav');
  const imageHash = createHash('sha256').update(plate).digest('hex'), soundHash = createHash('sha256').update(sound).digest('hex');
  const soundId = randomUUID();
  const sequenceId = randomUUID(), occurrenceId = randomUUID();
  const property = 'transform.offsetX' as const;
  const project = ProjectSchema.parse({
    ...fixture, id: created.project.id,
    assets: [...fixture.assets.map(asset => ({ ...asset, ...(asset.kind === 'image' && { width: 16, height: 12 }), sha256: imageHash, relativePath: 'assets/' + asset.relativePath })),
      { id: soundId, name: '声音', kind: 'audio', relativePath: 'assets/retained.wav', mimeType: 'audio/wav', durationMs: 250, sha256: soundHash }],
    shots: fixture.shots.map(shot => ({ ...shot, audioClips: [{ id: randomUUID(), name: '响点', assetId: soundId, startMs: 500, endMs: 700, role: 'sfx', offsetMs: 0, volume: 1 }], layers: shot.layers.map(layer => layer.id !== IDS.layerAsset ? layer : {
      ...layer, shotMotion: { tracks: [{ target: { kind: 'layer', layerId: layer.id }, property,
        keys: [0, 500, 1000, 1500].map(timeMs => ({ timeMs, value: 30, interpolationToNext: 'linear' })) }] },
    }) })),
    activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '出场', occurrences: [
      { id: randomUUID(), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2000 },
      { id: occurrenceId, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2000 },
    ] }],
  });
  for (const asset of project.assets) await writeFile(path.join(root, asset.relativePath), asset.kind === 'audio' ? sound : plate);
  await projects.save(root, project);
  editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
  let finishAccept: (() => void) | undefined;
  let dispatches = 0;
  const playback: { project: Parameters<Parameters<typeof executeDesktopAutomation>[1]>[0];
    retained: Parameters<Parameters<typeof executeDesktopAutomation>[1]>[4]; timeMs?: number }[] = [];
  const preview: Parameters<typeof executeDesktopAutomation>[1] = (view, _shot, _range, geometry, retained) => {
    playback.push({ project: view, retained, timeMs: geometry?.startTimeMs }); return true;
  };
  const wire = await openWire(dir, request => {
    if (request.command.name === 'rehearsal' && request.command.action.kind === 'occurrence-key-accept') {
      dispatches++;
      return new Promise(resolve => { finishAccept = () => resolve(executeDesktopAutomation(request, preview)); });
    }
    const result = executeDesktopAutomation(request, preview);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false,
      navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    return result;
  });
  const { port, credential } = JSON.parse(await readFile(wire.file, 'utf8'));
  let session = { projectId: project.id, sessionId: wire.sessionId, instanceId: editorProjectStore.getProjectInstanceId()! };
  const send = (action: object) => wire.rehearsal({ name: 'rehearsal', session, action: {
    expectedRevision: editorProjectStore.getSnapshot()!.revision, ...action,
  } });
  const socket = createConnection({ host: '127.0.0.1', port });
  try {
    const proposed = await send({ kind: 'occurrence-key-start', input: {
      projectId: project.id, sequenceId, occurrenceId, shotId: IDS.shot, layerId: IDS.layerAsset,
      property, keyTimeMs: 1000, startMs: 500, endMs: 1501, value: 50,
    } });
    expect(proposed).toMatchObject({ ok: true, data: { status: 'occurrence-key-proposed' } });
    const setId = proposed.data.setId;
    const reviewed = await send({ kind: 'occurrence-key-review', setId, preview: 'candidate' });
    expect(reviewed).toMatchObject({ ok: true, data: { status: 'occurrence-key-reviewed', previewed: true } });
    const candidateTakeId = reviewed.data.candidateTakeId;
    const proposedDraftId = proposedIdRetained ? setId : randomUUID();
    expect(await send({ kind: 'retain', setId, candidateId: setId, draftId: proposedDraftId })).toMatchObject({ ok: true });
    socket.write(JSON.stringify({ protocol: DESKTOP_AUTOMATION_PROTOCOL, credential, command: {
      name: 'rehearsal', session, action: { kind: 'occurrence-key-accept', setId, candidateTakeId, confirm: true,
        expectedRevision: editorProjectStore.getSnapshot()!.revision },
    } }) + '\n');
    await vi.waitFor(() => expect(finishAccept).toBeDefined());
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
    socket.destroy();
    await closed;
    // Let Main process the peer close before the dispatched write settles.
    await new Promise(resolve => setTimeout(resolve, 20));
    finishAccept!();
    await vi.waitFor(async () => expect(await send({ kind: 'list-drafts', offset: 0, limit: 24 }))
      .toMatchObject({ ok: true, data: { summaries: expect.arrayContaining([expect.objectContaining({
        id: setId, occurrenceKeyArchive: expect.objectContaining({ decision: proposedIdRetained ? 'proposed' : 'accepted',
          ...(!proposedIdRetained && { takeId: candidateTakeId }), input: expect.any(Object) }),
      })]) } }));
    expect(dispatches).toBe(1);
    await vi.waitFor(() => expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1));
    expect(await send({ kind: 'occurrence-key-review', setId }))
      .toMatchObject({ ok: true, data: { status: 'occurrence-key-accepted', takeId: candidateTakeId, currentPinMatches: true, archiveStatus: proposedIdRetained ? 'unavailable' : 'retained' } });
    expect(editorProjectStore.undo()).toBe(true);
    expect(await send({ kind: 'occurrence-key-review', setId, expectedRevision: editorProjectStore.getSnapshot()!.revision - 1 }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(await send({ kind: 'occurrence-key-review', setId, preview: 'candidate' }))
      .toMatchObject({ ok: true, data: { status: 'occurrence-key-accepted', takeId: candidateTakeId, currentPinMatches: false, archiveStatus: proposedIdRetained ? 'unavailable' : 'retained' } });
    if (!proposedIdRetained) expect(await send({ kind: 'discard-draft', draftId: setId })).toMatchObject({ ok: true });
    expect(await send({ kind: 'occurrence-key-review', setId })).toMatchObject({ ok: true, data: { archiveStatus: 'unavailable' } });
    const explicitDraftId = randomUUID();
    expect(await send({ kind: 'retain', setId, candidateId: setId, draftId: explicitDraftId })).toMatchObject({ ok: true, data: { draftId: explicitDraftId } });
    expect(await send({ kind: 'occurrence-key-review', setId })).toMatchObject({ ok: true, data: { archiveStatus: 'retained', draftId: explicitDraftId, currentPinMatches: false } });
    expect(await send({ kind: 'retain', setId, candidateId: setId, draftId: proposedDraftId })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(await send({ kind: 'occurrence-key-review', setId })).toMatchObject({ ok: true, data: { archiveStatus: 'retained', draftId: explicitDraftId, currentPinMatches: false } });
    if (!proposedIdRetained) {
      expect(await send({ kind: 'discard-draft', draftId: proposedDraftId })).toMatchObject({ ok: true });
      expect(await send({ kind: 'occurrence-key-review', setId })).toMatchObject({ ok: true, data: { archiveStatus: 'retained', draftId: explicitDraftId, currentPinMatches: false } });
    }
    const implicit = await send({ kind: 'retain', setId, candidateId: setId });
    expect(implicit).toMatchObject({ ok: true, data: { draftId: proposedIdRetained ? explicitDraftId : setId } });
    const savedDraftId = implicit.data.draftId;
    expect(await send({ kind: 'retain', setId, candidateId: setId })).toMatchObject({ ok: true, data: { draftId: savedDraftId, reused: true } });
    expect(await send({ kind: 'occurrence-key-review', setId })).toMatchObject({ ok: true, data: { archiveStatus: 'retained', draftId: savedDraftId, currentPinMatches: false } });
    if (proposedIdRetained) {
      expect(await send({ kind: 'resume', draftId: setId })).toMatchObject({ ok: true, data: { status: 'occurrence-key-archive', archive: { decision: 'proposed' } } });
      // Another readable receipt for the same take at a different accepted
      // revision must not satisfy the exact historical acceptance lookup.
      const { createRehearsalDraftStore } = await import('../../src/main/ipc/desktop-automation-rehearsal-drafts');
      const store = createRehearsalDraftStore(dir);
      const accepted = await store.get(project.id, root, explicitDraftId);
      expect(await store.retain(project.id, root, { ...accepted, id: candidateTakeId, occurrenceKeyArchive: {
        ...accepted.occurrenceKeyArchive!, acceptedRevision: accepted.occurrenceKeyArchive!.acceptedRevision! + 1,
      } })).toBe('stored');
      expect(await send({ kind: 'discard-draft', draftId: explicitDraftId })).toMatchObject({ ok: true });
      const absent = await send({ kind: 'occurrence-key-review', setId });
      expect(absent).toMatchObject({ ok: true, data: { archiveStatus: 'unavailable' } });
      expect(absent.data).not.toHaveProperty('draftId');
      const [fallback, concurrent] = await Promise.all([
        send({ kind: 'retain', setId, candidateId: setId }), send({ kind: 'retain', setId, candidateId: setId }),
      ]);
      expect(fallback).toMatchObject({ ok: true, data: { draftId: expect.any(String) } });
      expect(concurrent).toMatchObject({ ok: true, data: { draftId: fallback.data.draftId } });
      expect([fallback.data.reused, concurrent.data.reused].sort()).toEqual([false, true]);
      const listed = await send({ kind: 'list-drafts', offset: 0, limit: 24 });
      expect(listed.data.total).toBe(3); // the proposed archive, wrong-revision archive, and one exact fallback
      expect([setId, candidateTakeId]).not.toContain(fallback.data.draftId);
      expect(await send({ kind: 'retain', setId, candidateId: setId })).toMatchObject({ ok: true, data: { draftId: fallback.data.draftId, reused: true } });
      expect(await send({ kind: 'occurrence-key-review', setId })).toMatchObject({ ok: true, data: { archiveStatus: 'retained', draftId: fallback.data.draftId } });
      expect(dispatches).toBe(1);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      return;
    }
    expect(dispatches).toBe(1);
    // Actual saved archive with both image/audio bytes, then Project disk
    // save and independent reopen. No old operation is replayed.
    const saved = editorProjectStore.getSnapshot()!.project;
    await projects.save(root, saved);
    editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    session = { ...session, instanceId: editorProjectStore.getProjectInstanceId()! };
    const before = editorProjectStore.getSnapshot()!;
    const scope = { sequenceId, occurrenceId };
    const resume = { kind: 'resume', draftId: setId };
    const availability = await send(resume);
    expect(availability, String(availability.data?.reason)).toMatchObject({ ok: true, data: { status: 'occurrence-key-archive', previewAvailable: true,
      neighborhood: { frames: [{ offset: -1, sample: { frame: 71, timeMs: 2958 } }, { offset: 0, sample: { frame: 72, timeMs: 3000 } },
        { offset: 1, sample: { frame: 73, timeMs: 3041 } }] } } });
    expect(await send({ ...resume, occurrencePreview: { ...scope, occurrenceId: randomUUID(), variant: 'original' } }))
      .toMatchObject({ ok: true, data: { previewAvailable: false } });
    playback.length = 0;
    for (const variant of ['original', 'candidate']) expect(await send({ ...resume, occurrencePreview: { ...scope, variant, frame: 73 } }))
      .toMatchObject({ ok: true, data: { previewAvailable: true, previewed: true, comparisonSample: { frame: 73, timeMs: 3041 } } });
    expect(await send({ ...resume, occurrencePreview: { ...scope, variant: 'candidate', frame: 20 } }))
      .toMatchObject({ ok: true, data: { previewAvailable: false } });
    expect(playback.map(row => row.timeMs)).toEqual([3041, 3041]);
    expect(playback).toHaveLength(2);
    expect(playback.map(row => row.project.editorialSequences![0]!.occurrences[1]!.takeId)).toEqual([undefined, candidateTakeId]);
    expect(playback.map(row => row.project.editorialSequences![0]!.occurrences[0]!.takeId)).toEqual([undefined, undefined]);
    expect(playback.every(row => row.retained?.historicalAudioIds.has(soundId) && row.retained.unlistedImagesUnavailable)).toBe(true);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    editorProjectStore.editProject(current => ({ ...current, shots: current.shots.map(shot => ({ ...shot,
      layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x: layer.x + 1 } : layer) })) }), '导演另行修改');
    expect(await send({ ...resume, occurrencePreview: { ...scope, variant: 'candidate' } }))
      .toMatchObject({ ok: true, data: { previewAvailable: false, reason: expect.stringContaining('基线') } });
    expect(editorProjectStore.undo()).toBe(true);
    const restored = editorProjectStore.getSnapshot()!;
    expect(restored.project).toEqual(before.project);
    const { createRehearsalDraftStore } = await import('../../src/main/ipc/desktop-automation-rehearsal-drafts');
    const store = createRehearsalDraftStore(dir);
    const archived = await store.resume(project.id, root, setId);
    expect(archived.occurrenceKeyComparison).toBeDefined();
    const oldId = randomUUID();
    await store.retain(project.id, root, { ...archived, id: oldId, occurrenceKeyComparison: undefined });
    expect(await send({ kind: 'resume', draftId: oldId })).toMatchObject({ ok: true, data: { previewAvailable: false } });
    const [ownerDirectory] = await readdir(path.join(dir, 'rehearsal-drafts'));
    await rm(path.join(dir, 'rehearsal-drafts', ownerDirectory!, 'images', soundHash));
    expect(await send({ ...resume, occurrencePreview: { ...scope, variant: 'candidate' } }))
      .toMatchObject({ ok: true, data: { previewAvailable: false, reason: expect.stringContaining('素材') } });
    expect(playback).toHaveLength(2); expect(dispatches).toBe(1);
    expect(editorProjectStore.getSnapshot()).toBe(restored);
  } finally {
    socket.destroy(); wire.stop(); editorProjectStore.clear(); await rm(dir, { recursive: true, force: true });
  }
});

it.each(['disconnect while pending', 'disconnect with unread reply'])('keeps the original occurrence sound collector (%s) until the exact acknowledgement', async (mode) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-occurrence-sound-accept-'));
  const projectId = randomUUID(), sequenceId = randomUUID(), occurrenceId = randomUUID();
  const otherOccurrenceId = randomUUID(), otherSetId = randomUUID();
  const setId = randomUUID(), candidateTakeId = randomUUID(), sourceAssetId = randomUUID();
  let finishAccept: (() => void) | undefined;
  let accepted = false, dispatches = 0, holdLookup = true;
  let finishLookup: (() => void) | undefined;
  const wire = await openWire(dir, request => {
    if (request.command.name !== 'rehearsal') throw Error('Unexpected command');
    const action = request.command.action;
    if (action.kind === 'occurrence-sound-accept') {
      dispatches++;
      return new Promise(resolve => { finishAccept = () => {
        accepted = true; resolve({ ok: true, data: { status: 'occurrence-sound-accepted', takeId: candidateTakeId, revision: 2 } });
      }; });
    }
    if (action.kind === 'occurrence-sound-find') {
      const result = { ok: true as const, data: {
        status: 'occurrence-sound-found', setId: action.occurrenceId === otherOccurrenceId ? otherSetId : setId, ...(accepted && { accepted: { takeId: candidateTakeId, revision: 2 } }),
      } };
      if (holdLookup && action.occurrenceId === occurrenceId) {
        holdLookup = false;
        return new Promise(resolve => { finishLookup = () => resolve(result); });
      }
      return result;
    }
    if (action.kind === 'release') return { ok: true, data: { status: 'released' } };
    throw Error('Unexpected rehearsal action');
  });
  const { port, credential } = JSON.parse(await readFile(wire.file, 'utf8'));
  const session = { projectId, sessionId: wire.sessionId, instanceId: 1 };
  const accept = { kind: 'occurrence-sound-accept', setId, candidateTakeId, sourceAssetId, expectedRevision: 1, confirm: true };
  const send = (action: object) => wire.rehearsal({ name: 'rehearsal', session, action });
  const socket = createConnection({ host: '127.0.0.1', port });
  try {
    const earlierLookup = send({ kind: 'occurrence-sound-find', sequenceId, occurrenceId, expectedRevision: 1 });
    await vi.waitFor(() => expect(finishLookup).toBeDefined());
    socket.write(JSON.stringify({ protocol: DESKTOP_AUTOMATION_PROTOCOL, credential,
      command: { name: 'rehearsal', session, action: accept } }) + '\n');
    await vi.waitFor(() => expect(finishAccept).toBeDefined());
    if (mode === 'disconnect with unread reply') {
      const buffered = new Promise<void>((resolve, reject) => {
        socket.once('readable', resolve); socket.once('error', reject);
      });
      finishAccept!();
      await buffered;
    }
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
    socket.destroy();
    await closed;
    finishLookup!();
    expect(await earlierLookup).toMatchObject({ ok: false });
    if (mode === 'disconnect while pending')
      expect(await send({ kind: 'occurrence-sound-find', sequenceId, occurrenceId, expectedRevision: 1 })).toMatchObject({ ok: false });
    expect(await send({ kind: 'occurrence-sound-find', sequenceId, occurrenceId: otherOccurrenceId, expectedRevision: 1 })).toMatchObject({ ok: true, data: { setId: otherSetId } });
    expect(await send({ kind: 'release', setId })).toMatchObject({ ok: false });
    expect(await send(accept)).toMatchObject({ ok: false });
    expect(await send({ kind: 'release', setId: randomUUID() })).toMatchObject({ ok: true });
    if (mode === 'disconnect while pending') finishAccept!();
    // Let Main's original collector settle without consuming an exact lookup.
    await vi.waitFor(async () => expect(await send({ kind: 'occurrence-sound-find', sequenceId, occurrenceId: otherOccurrenceId, expectedRevision: 2 }))
      .toMatchObject({ ok: true, data: { setId: otherSetId, accepted: { takeId: candidateTakeId, revision: 2 } } }));
    expect(await send({ kind: 'release', setId })).toMatchObject({ ok: false });
    expect(await send(accept)).toMatchObject({ ok: false });
    // Main successfully writes the exact lookup reply, but the receiving
    // process never parses it (bytes remain in its unconsumed read buffer).
    const unread = createConnection({ host: '127.0.0.1', port });
    try {
      const buffered = new Promise<void>((resolve, reject) => {
        unread.once('readable', resolve); unread.once('error', reject);
      });
      unread.write(JSON.stringify({ protocol: DESKTOP_AUTOMATION_PROTOCOL, credential,
        command: { name: 'rehearsal', session, action: { kind: 'occurrence-sound-find', sequenceId, occurrenceId, expectedRevision: 2 } } }) + '\n');
      await buffered;
      unread.destroy();
      expect(await send({ kind: 'release', setId })).toMatchObject({ ok: false });
    } finally { unread.destroy(); }
    // An exact original set cannot be silently replaced by an unrelated group.
    expect(await send({ kind: 'occurrence-sound-find', sequenceId, occurrenceId: otherOccurrenceId, expectedSetId: setId, expectedRevision: 2 }))
      .toMatchObject({ ok: false, outcomeUnknown: true });
    const found = await send({ kind: 'occurrence-sound-find', sequenceId, occurrenceId, expectedSetId: setId, expectedRevision: 2 });
    expect(found).toMatchObject({ ok: true, data: { acceptanceReceipt: expect.any(String), accepted: { takeId: candidateTakeId, revision: 2 } } });
    expect(await send({ kind: 'release', setId })).toMatchObject({ ok: false });
    const ack = { kind: 'occurrence-sound-ack', setId, acceptanceReceipt: found.data.acceptanceReceipt };
    expect(await send({ ...ack, setId: otherSetId })).toMatchObject({ ok: false });
    expect(await send({ ...ack, acceptanceReceipt: randomUUID() })).toMatchObject({ ok: false });
    expect(await send({ kind: 'release', setId })).toMatchObject({ ok: false });
    expect(await send(ack)).toMatchObject({ ok: true });
    expect(await send({ kind: 'release', setId })).toMatchObject({ ok: true });
    expect(dispatches).toBe(1);
  } finally { socket.destroy(); wire.stop(); await rm(dir, { recursive: true, force: true }); }
});

it('settles a definite preview-open rejection by exact receipt without replaying or discarding reviewed sound choices', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-occurrence-sound-rejected-'));
  const projectId = randomUUID(), sequenceId = randomUUID(), occurrenceId = randomUUID();
  const setId = randomUUID(), candidateTakeId = randomUUID(), otherTakeId = randomUUID(), sourceAssetId = randomUUID();
  let attempts = 0, previewOpen = true, accepted = false;
  const wire = await openWire(dir, request => {
    if (request.command.name !== 'rehearsal') throw Error('Unexpected command');
    const action = request.command.action;
    if (action.kind === 'occurrence-sound-accept') {
      attempts++;
      if (previewOpen) return { ok: false, code: 'INVALID_REQUEST', message: '请先关闭当前预览窗口。' };
      accepted = true;
      return { ok: true, data: { status: 'occurrence-sound-accepted', takeId: candidateTakeId, revision: 2 } };
    }
    if (action.kind === 'occurrence-sound-find') return { ok: true, data: {
      status: 'occurrence-sound-found', setId, viewed: accepted ? [] : [candidateTakeId, otherTakeId],
      recoveryState: accepted ? 'accepted' : 'not-executed',
      ...(accepted && { accepted: { takeId: candidateTakeId, revision: 2 } }),
    } };
    throw Error('Unexpected rehearsal action');
  });
  const session = { projectId, sessionId: wire.sessionId, instanceId: 1 };
  const send = (action: object) => wire.rehearsal({ name: 'rehearsal', session, action });
  const accept = { kind: 'occurrence-sound-accept', setId, candidateTakeId, sourceAssetId, expectedRevision: 1, confirm: true };
  try {
    expect(await send(accept)).toMatchObject({ ok: false, code: 'INVALID_REQUEST', message: '请先关闭当前预览窗口。' });
    expect(await send(accept)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    const original = await send({ kind: 'occurrence-sound-find', sequenceId, occurrenceId, expectedSetId: setId, expectedRevision: 1 });
    expect(original).toMatchObject({ ok: true, data: { recoveryState: 'not-executed', viewed: [candidateTakeId, otherTakeId],
      acceptanceReceipt: expect.any(String) } });
    expect(attempts).toBe(1);
    expect(await send({ kind: 'occurrence-sound-ack', setId, acceptanceReceipt: original.data.acceptanceReceipt })).toMatchObject({ ok: true });
    previewOpen = false;
    const success = await send(accept);
    expect(success).toMatchObject({ ok: true, data: { status: 'occurrence-sound-accepted', takeId: candidateTakeId, revision: 2 } });
    expect(attempts).toBe(2);
    expect(await send(accept)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(attempts).toBe(2);
  } finally { wire.stop(); await rm(dir, { recursive: true, force: true }); }
});

it('rechecks the hand, prop and registered ROI media bytes at proof-bound start, review and acceptance', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-visible-grip-pin-'));
  const root = path.join(dir, 'episode.pandastage');
  const projects = new ProjectService();
  const created = await projects.create(root, { name: '可见手点' });
  const base = buildProject(), handAsset = randomUUID(), propAsset = randomUUID(), sequenceId = randomUUID(), first = randomUUID(), second = randomUUID();
  const peak = frameTimeMs(5, 24), property = 'transform.offsetX' as const;
  const red = [220, 10, 10, 255], blue = [10, 10, 220, 255];
  const handPng = encodeRgbaPng({ width: 100, height: 100, data: Uint8Array.from(Array.from({ length: 10000 }, () => red).flat()) });
  const propPng = encodeRgbaPng({ width: 120, height: 120, data: Uint8Array.from(Array.from({ length: 14400 }, (_, i) =>
    i === 50 * 120 + 27 ? [0, 0, 0, 0] : blue).flat()) });
  const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const handPath = path.join(root, 'assets/hand.png'), propPath = path.join(root, 'assets/prop.png');
  await writeFile(handPath, handPng); await writeFile(propPath, propPng);
  const source = base.assets.find(asset => asset.id === IDS.assetBg)!;
  const handLayer = IDS.layerBg, propLayer = IDS.layerAsset;
  const ordinary = ProjectSchema.parse({ ...base, id: created.project.id, characters: [], voiceProfiles: [],
    assets: [{ ...source, id: handAsset, usage: 'character', relativePath: 'assets/hand.png', width: 100, height: 100, sha256: hash(handPng) },
      { ...source, id: propAsset, usage: 'prop', relativePath: 'assets/prop.png', width: 120, height: 120, sha256: hash(propPng) }],
    shots: [{ ...base.shots[0]!, backgroundLayerId: null, dialogues: [], audioClips: [], timelineEvents: [],
      layers: [{ ...base.shots[0]!.layers[0]!, x: 300, y: 300, source: { kind: 'asset', assetId: handAsset } },
        { ...base.shots[0]!.layers[1]!, x: 325, y: 310, source: { kind: 'asset', assetId: propAsset },
          shotMotion: { tracks: [{ target: { kind: 'layer', layerId: propLayer }, property,
            keys: [0, 4, 5, 6, 10, 20].map(frame => ({ timeMs: frameTimeMs(frame, 24), value: 0, interpolationToNext: 'linear' })) }] } }] }],
  });
  const fork = editShotTake(ordinary, IDS.shot, { kind: 'fork', name: '滑开版' });
  const baselineTakeId = listShotTakes(fork, IDS.shot)!.find(row => !row.active)!.id;
  const candidateTakeId = listShotTakes(fork, IDS.shot)!.find(row => row.active)!.id;
  const slipped = preserveShotTakes(fork, ProjectSchema.parse({ ...fork, shots: fork.shots.map(shot => ({
    ...shot, layers: shot.layers.map(layer => layer.id !== propLayer ? layer : { ...layer,
      shotMotion: { tracks: layer.shotMotion!.tracks.map(track => ({ ...track,
        keys: track.keys.map(key => key.timeMs === peak ? { ...key, value: 8 } : key) })) } }),
  })) }));
  const scoped = ProjectSchema.parse({ ...slipped, activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '双出镜', occurrences: [
    { id: first, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000, takeId: baselineTakeId },
    { id: second, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000, takeId: candidateTakeId },
  ] }] });
  const rgba = new Uint8Array(scoped.width * scoped.height * 4);
  for (let y = 250; y < 350; y++) for (let x = 250; x < 350; x++) rgba.set(red, (y * scoped.width + x) * 4);
  for (let y = 250; y < 370; y++) for (let x = 273; x < 393; x++) if (x !== 300 || y !== 300)
    rgba.set(blue, (y * scoped.width + x) * 4);
  const png = encodeRgbaPng({ width: scoped.width, height: scoped.height, data: rgba });
  const media = {
    getByteLength: async (_root: string, asset: typeof scoped.assets[number]) => asset.id === handAsset ? handPng.length : propPng.length,
    read: async (_root: string, _project: typeof scoped, asset: typeof scoped.assets[number]) =>
      ({ bytes: asset.id === handAsset ? handPng : propPng, mimeType: 'image/png' }),
  };
  const contour = await readRigidOcclusionContour(root, media, scoped, scoped.shots[0]!, peak, 29, {
    subjectLayerId: handLayer, occluderLayerId: propLayer, regionKind: 'hand', eyeRegion: { x: 300, y: 300, width: 1, height: 1 },
  }, png, 'static');
  expect(contour?.exposedPixels).toBe(1);
  // The retained two-layer frame is unchanged by this transparent foreground,
  // but the current registration also binds the overlapping third image.
  const foregroundAsset = randomUUID(), distantAsset = randomUUID();
  const foregroundPath = path.join(root, 'assets/foreground.png'), distantPath = path.join(root, 'assets/distant.png');
  const transparent = encodeRgbaPng({ width: 100, height: 100, data: new Uint8Array(40000) });
  await writeFile(foregroundPath, transparent); await writeFile(distantPath, transparent);
  const withForeground = ProjectSchema.parse({ ...scoped,
    assets: [...scoped.assets,
      { ...source, id: foregroundAsset, relativePath: 'assets/foreground.png', usage: 'prop', width: 100, height: 100, sha256: hash(transparent) },
      { ...source, id: distantAsset, relativePath: 'assets/distant.png', usage: 'prop', width: 100, height: 100, sha256: hash(transparent) }],
    shots: scoped.shots.map(shot => ({ ...shot, layers: [...shot.layers,
      { ...shot.layers[0]!, id: randomUUID(), zIndex: 2, x: 300, y: 300, source: { kind: 'asset', assetId: foregroundAsset } },
      { ...shot.layers[0]!, id: randomUUID(), zIndex: 3, x: 600, y: 400, source: { kind: 'asset', assetId: distantAsset } }] })),
  });
  const project = recordRetainedOcclusionPicture(withForeground, { ...contour!, timeMs: 1208, sourceTimeMs: peak, jobId: randomUUID(),
    projectId: scoped.id, shotId: IDS.shot, sequenceId, occurrenceId: second, takeId: candidateTakeId, candidateId: randomUUID(),
    candidateVersion: 1, revision: 1, subjectLayerId: handLayer, occluderLayerId: propLayer, regionKind: 'hand' }, 'visible-hand');
  const markId = project.shots[0]!.reviewMarks![0]!.id;
  await projects.save(root, project); editorProjectStore.open(root, project);
  const wire = await openWire(dir, request => {
    const result = executeDesktopAutomation(request, () => true);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    return result;
  }, undefined, () => true, candidateRoot => {
    const snapshot = editorProjectStore.getSnapshot();
    return candidateRoot === root && snapshot ? { ...snapshot, openInstanceId: editorProjectStore.getProjectInstanceId()! } : null;
  });
  try {
    const session = { projectId: project.id, sessionId: wire.sessionId, instanceId: editorProjectStore.getProjectInstanceId()! };
    const send = (action: object) => wire.rehearsal({ name: 'rehearsal', session, action: {
      expectedRevision: editorProjectStore.getSnapshot()!.revision, ...action,
    } });
    const grip = { baselineTakeId, candidateTakeId, handPoint: { layerId: handLayer, partId: handLayer + ':whole-image', x: 0.5, y: 0.5 },
      propPoint: { layerId: propLayer, partId: propLayer + ':whole-image', x: 0.5, y: 0.5 }, gripStartFrame: 0, releaseFrame: 10 };
    const check = inspectGripSlip(project, { ...grip, shotId: IDS.shot });
    expect(check.worstSlipFrame).toMatchObject({ frame: 5, addedSlipPx: 8 });
    const input = { projectId: project.id, sequenceId, occurrenceId: second, shotId: IDS.shot, layerId: propLayer,
      property, keyTimeMs: peak, startMs: frameTimeMs(4, 24), endMs: frameTimeMs(6, 24) + 1, value: 0,
      gripProof: { ...grip, manualVisibleMark: true, visibleHandMarkId: markId, checkDigest: check.checkDigest } };
    await writeFile(handPath, propPng);
    expect(await send({ kind: 'occurrence-key-start', input })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    await writeFile(handPath, handPng);
    await writeFile(foregroundPath, handPng);
    expect(await send({ kind: 'occurrence-key-start', input })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    await writeFile(foregroundPath, transparent);
    await writeFile(distantPath, handPng);
    const proposed = await send({ kind: 'occurrence-key-start', input });
    expect(proposed).toMatchObject({ ok: true, data: { status: 'occurrence-key-proposed' } });
    const setId = proposed.data.setId;
    await writeFile(propPath, handPng);
    expect(await send({ kind: 'occurrence-key-review', setId, preview: 'candidate' })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    await writeFile(propPath, propPng);
    await writeFile(foregroundPath, handPng);
    expect(await send({ kind: 'occurrence-key-review', setId, preview: 'candidate' })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    await writeFile(foregroundPath, transparent);
    const reviewed = await send({ kind: 'occurrence-key-review', setId, preview: 'candidate' });
    expect(reviewed).toMatchObject({ ok: true, data: { status: 'occurrence-key-reviewed', previewed: true } });
    await writeFile(handPath, propPng);
    expect(await send({ kind: 'occurrence-key-accept', setId, candidateTakeId: reviewed.data.candidateTakeId, confirm: true }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    await writeFile(handPath, handPng);
    expect(await send({ kind: 'occurrence-key-accept', setId, candidateTakeId: reviewed.data.candidateTakeId, confirm: true }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    const refreshed = await send({ kind: 'occurrence-key-review', setId, preview: 'candidate' });
    expect(refreshed).toMatchObject({ ok: true, data: { status: 'occurrence-key-reviewed' } });
    await writeFile(foregroundPath, handPng);
    expect(await send({ kind: 'occurrence-key-accept', setId, candidateTakeId: refreshed.data.candidateTakeId, confirm: true }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    await writeFile(foregroundPath, transparent);
    expect(await send({ kind: 'occurrence-key-accept', setId, candidateTakeId: refreshed.data.candidateTakeId, confirm: true }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    const reviewedAgain = await send({ kind: 'occurrence-key-review', setId, preview: 'candidate' });
    expect(reviewedAgain).toMatchObject({ ok: true, data: { status: 'occurrence-key-reviewed' } });
    expect(await send({ kind: 'occurrence-key-accept', setId, candidateTakeId: reviewedAgain.data.candidateTakeId, confirm: true }))
      .toMatchObject({ ok: true, data: { status: 'occurrence-key-accepted' } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  } finally { wire.stop(); editorProjectStore.clear(); await rm(dir, { recursive: true, force: true }); }
});

it.each(['initially-missing', 'fully-ready', 'preserved'] as const)(
  'previews and adopts an independent casting row with %s media and rejects selected-byte mutation during confirmation',
  async mode => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-grid-casting-independent-'));
  const root = path.join(dir, 'cast.pandastage'), projects = new ProjectService();
  const created = await projects.create(root, { name: '独立选角核对' });
  const fixture = buildProject();
  const originalActor = fixture.characters[0]!, originalVoice = fixture.voiceProfiles[0]!;
  if (originalActor.mode !== 'single-image') throw Error('fixture');
  const actorIds = [randomUUID(), randomUUID()], assetIds = [randomUUID(), randomUUID()], voiceIds = [randomUUID(), randomUUID()];
  const assets = await Promise.all([...fixture.assets, ...assetIds.map((id, i) => ({
    ...fixture.assets[0]!, id, name: '演员画稿' + i, relativePath: 'actor-' + i + '.png',
  }))].map(async (asset, index) => {
    const bytes = encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(17 + index, 18, 19, 255) });
    const relativePath = 'assets/' + asset.relativePath;
    if (mode !== 'initially-missing' || asset.id !== assetIds[0]) await writeFile(path.join(root, relativePath), bytes);
    return { ...asset, width: 1, height: 1, relativePath, sha256: createHash('sha256').update(bytes).digest('hex') };
  }));
  const characters = [...fixture.characters, ...actorIds.map((id, i) => {
    const expressionId = randomUUID();
    return { ...originalActor, id, name: '批准演员' + i, baseAssetId: assetIds[i], defaultVoiceProfileId: voiceIds[i],
      expressions: [{ id: expressionId, name: '正常', assetId: assetIds[i] }], defaultExpressionId: expressionId };
  })];
  await projects.save(root, ProjectSchema.parse({ ...fixture, id: created.project.id, assets, characters,
    voiceProfiles: [...fixture.voiceProfiles, ...voiceIds.map((id, i) => ({ ...originalVoice, id, characterId: actorIds[i] }))] }));
  editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
  const initial = editorProjectStore.getSnapshot()!, instanceId = editorProjectStore.getProjectInstanceId()!;
  const selectedFile = path.join(root, assets.find(asset => asset.id === assetIds[1])!.relativePath);
  const originalBytes = await readFile(selectedFile);
  const damaged = encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(255, 0, 0, 255) });
  let mutateAfterRetention = false, mutatedDuringRetention = false, finalDispatches = 0;
  const draftsModule = await import('../../src/main/ipc/desktop-automation-rehearsal-drafts');
  const createDrafts = draftsModule.createRehearsalDraftStore;
  const spy = vi.spyOn(draftsModule, 'createRehearsalDraftStore').mockImplementationOnce(location => {
    const store = createDrafts(location);
    const realRetain = store.retain.bind(store);
    store.retain = async (...args) => {
      const result = await realRetain(...args);
      if (mutateAfterRetention) {
        mutateAfterRetention = false;
        // The formal retain path has already captured valid original bytes.
        // Mutate only now, while the Main confirmation is still awaiting it.
        await writeFile(selectedFile, damaged);
        mutatedDuringRetention = true;
      }
      return result;
    };
    return store;
  });
  const wire = await openWire(dir, request => {
    if (request.rehearsalConfirmationId && request.command.name === 'rehearsal' && request.command.action.kind === 'confirm') finalDispatches++;
    const result = executeDesktopAutomation(request, () => true);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false,
      lifecycleAvailable: true, visualAvailable: true,
    };
    return result;
  }, undefined, () => true, currentRoot => currentRoot === root ? {
    ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId()!, dirty: false,
  } : null);
  spy.mockRestore();
  const client = startClient(wire.file);
  const session = { sessionId: wire.sessionId, projectId: initial.project.id, instanceId };
  const run = async (action: object) => (await client.send({ name: 'rehearsal', session, action })).result as DesktopAutomationResult;
  const setId = randomUUID();
  try {
    const registration = await run({ kind: 'start-batch', planId: setId, expectedRevision: initial.revision, goal: '真实批准演员', shotIds: [IDS.shot],
      grid: { version: 1, labelPrefix: '选角', axes: [
        { kind: 'casting-role', label: '演员', shotId: IDS.shot, layerId: IDS.layerChar,
          values: actorIds, choices: actorIds.map(id => ({ id, characterId: id })) },
      ] } });
    expect(registration, JSON.stringify(registration)).toMatchObject({ ok: true, data: { mediaEvidence: mode === 'initially-missing' ? 'unverified-media' : 'actual-file-digests' } });
    const page = await run({ kind: 'batch-status', setId });
    if (!page.ok) throw Error(page.message);
    const rows = page.data.rows as { id: string }[];
    const prepared = await run({ kind: 'batch-advance', setId, expectedRevision: initial.revision, candidateIds: rows.map(row => row.id) });
    expect(prepared, JSON.stringify(prepared)).toMatchObject({ ok: true, data: { ready: 2 } });
    if (mode === 'preserved') {
      await writeFile(path.join(root, assets.find(asset => asset.id === assetIds[0])!.relativePath), damaged);
      expect(await run({ kind: 'batch-refresh-media', setId, expectedRevision: initial.revision,
        expectedBaseline: page.data.baselineDigest, changedAssetIds: [assetIds[0]] })).toMatchObject({ ok: true });
    }
    if (mode !== 'fully-ready') {
      expect(await run({ kind: 'preview', setId, candidateId: rows[0]!.id, shotId: IDS.shot })).toMatchObject({ ok: false });
      expect(await run({ kind: 'confirm', setId, candidateId: rows[0]!.id, expectedRevision: initial.revision })).toMatchObject({ ok: false });
    }
    await writeFile(selectedFile, damaged);
    expect(await run({ kind: 'preview', setId, candidateId: rows[1]!.id, shotId: IDS.shot })).toMatchObject({ ok: false });
    await writeFile(selectedFile, originalBytes);
    const preview = await run({ kind: 'preview', setId, candidateId: rows[1]!.id, shotId: IDS.shot });
    expect(preview, JSON.stringify(preview)).toMatchObject({ ok: true, data: { status: 'previewed' } });
    const confirm = { kind: 'confirm', setId, candidateId: rows[1]!.id, expectedRevision: initial.revision };
    mutateAfterRetention = true;
    const blocked = await run(confirm);
    expect(mutatedDuringRetention).toBe(true);
    expect(blocked, JSON.stringify(blocked)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(finalDispatches).toBe(0);
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    await writeFile(selectedFile, originalBytes);
    const confirmation = await run(confirm);
    expect(confirmation, JSON.stringify(confirmation)).toMatchObject({ ok: true, data: { status: 'confirmed', candidateId: rows[1]!.id } });
    expect(finalDispatches).toBe(1);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)?.source)
      .toMatchObject({ kind: 'character', characterId: actorIds[1] });
  } finally { client.stop(); wire.stop(); editorProjectStore.clear(); await rm(dir, { recursive: true, force: true }); }
});

it('continues a returned occurrence-key archive by +2 frames across the Main draft store and IPC stream (#2247)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-occurrence-retime-stream-'));
  const root = path.join(dir, 'episode.pandastage');
  const projects = new ProjectService();
  const created = await projects.create(root, { name: '出场续改流' });
  const fixture = buildProject();
  const plate = await readFile('tests/fixtures/assets/熊猫 图片.png');
  const imageHash = createHash('sha256').update(plate).digest('hex');
  const sequenceId = randomUUID(), first = randomUUID(), second = randomUUID(), exprEventId = randomUUID();
  const angryExpr = fixture.characters[0]!.expressions![1]!;
  const project = ProjectSchema.parse({
    ...fixture,
    id: created.project.id,
    assets: fixture.assets.map(asset => ({
      ...asset,
      ...(asset.kind === 'image' && { width: 16, height: 12 }),
      sha256: imageHash,
      relativePath: 'assets/' + asset.relativePath,
    })),
    shots: fixture.shots.map(shot => ({
      ...shot,
      durationMs: 2500,
      layers: shot.layers.map(layer => layer.id !== IDS.layerAsset ? layer : {
        ...layer,
        name: '麻袋',
        shotMotion: {
          tracks: [{
            target: { kind: 'layer' as const, layerId: layer.id },
            property: 'transform.offsetX' as const,
            keys: [
              { timeMs: 0, value: 240, interpolationToNext: 'linear' as const },
              { timeMs: 375, value: 280, interpolationToNext: 'linear' as const },
              { timeMs: 708, value: 341, interpolationToNext: 'linear' as const },
              { timeMs: 958, value: 372, interpolationToNext: 'linear' as const },
            ],
          }],
        },
      }),
      timelineEvents: [{ id: exprEventId, type: 'expression' as const, layerId: IDS.layerChar, startMs: 542, endMs: 542, expressionId: angryExpr.id }],
    })),
    activeEditorialSequenceId: sequenceId,
    editorialSequences: [{
      id: sequenceId, name: '两次出场',
      occurrences: [first, second].map(id => ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2000 })),
    }],
  });
  for (const asset of project.assets) await writeFile(path.join(root, asset.relativePath), plate);
  await projects.save(root, project);
  editorProjectStore.open(root, (await projects.openReadOnly(root)).project);

  const wire = await openWire(dir, request => {
    const result = executeDesktopAutomation(request, () => true);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false,
      lifecycleAvailable: true, visualAvailable: true,
    };
    return result;
  });
  const client = startClient(wire.file);
  let session = { sessionId: wire.sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const send = async (action: object) => (await client.send({
    name: 'rehearsal', session, action: { expectedRevision: editorProjectStore.getSnapshot()!.revision, ...action },
  })).result as DesktopAutomationResult;

  try {
    const started = await send({
      kind: 'occurrence-key-start',
      input: {
        projectId: project.id, sequenceId, occurrenceId: second, shotId: IDS.shot, layerId: IDS.layerAsset,
        property: 'transform.offsetX', keyTimeMs: 708, startMs: 375, endMs: 959, value: 460,
        protectedRanges: [{ startMs: 0, endMs: 330 }],
      },
    });
    expect(started).toMatchObject({ ok: true, data: { status: 'occurrence-key-proposed' } });
    if (!started.ok) throw Error(started.message);
    const oldSetId = started.data.setId as string;
    const reviewedOld = await send({ kind: 'occurrence-key-review', setId: oldSetId, preview: 'candidate' });
    if (!reviewedOld.ok) throw Error(reviewedOld.message);
    const oldTakeId = reviewedOld.data.candidateTakeId as string;
    const returned = await send({
      kind: 'retain', setId: oldSetId, candidateId: oldSetId,
      returnReview: { candidateTakeId: oldTakeId, reason: '袋口留空，只试晚两帧' },
    });
    expect(returned).toMatchObject({ ok: true, data: { status: 'retained', draftId: oldTakeId } });
    await send({ kind: 'release', setId: oldSetId });

    // Reopen project and independently shift expression 542 -> 458ms.
    editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    session = { ...session, instanceId: editorProjectStore.getProjectInstanceId()! };
    editorProjectStore.editProject(current => ProjectSchema.parse({
      ...current,
      shots: current.shots.map(shot => shot.id !== IDS.shot ? shot : {
        ...shot,
        timelineEvents: shot.timelineEvents.map(event => event.id === exprEventId ? { ...event, startMs: 458, endMs: 458 } : event),
      }),
    }), '怒吼提前两帧');
    const liveBefore = editorProjectStore.getSnapshot()!.project;

    // Unknown draft ID is rejected by Main before reaching Renderer.
    expect(await send({
      kind: 'resume', draftId: randomUUID(),
      occurrenceContinue: { sequenceId, occurrenceId: second, deltaFrames: 2 },
    })).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    // Historical comparison remains readable after independent expression edit.
    expect(await send({
      kind: 'resume', draftId: oldTakeId,
      occurrencePreview: { variant: 'candidate', sequenceId, occurrenceId: second },
    })).toMatchObject({ ok: true, data: { status: 'occurrence-key-archive', previewAvailable: true, previewed: true } });

    // Continue by +2 frames through Main's verified draft store.
    const continued = await send({
      kind: 'resume', draftId: oldTakeId,
      occurrenceContinue: { sequenceId, occurrenceId: second, deltaFrames: 2 },
    });
    expect(continued).toMatchObject({
      ok: true,
      data: {
        status: 'occurrence-key-proposed',
        continuedFromDraftId: oldTakeId,
        scope: { keyTimeMs: 708, targetTimeMs: 792, value: 341, startMs: 375, endMs: 959, protectedRanges: [{ startMs: 0, endMs: 330 }] },
      },
    });
    if (!continued.ok) throw Error(continued.message);
    const nextSetId = continued.data.setId as string;
    const reviewedNext = await send({ kind: 'occurrence-key-review', setId: nextSetId, preview: 'candidate' });
    expect(reviewedNext).toMatchObject({ ok: true, data: { status: 'occurrence-key-reviewed', previewed: true, candidatePreviewRequested: true } });
    if (!reviewedNext.ok) throw Error(reviewedNext.message);
    const accepted = await send({
      kind: 'occurrence-key-accept', setId: nextSetId,
      candidateTakeId: reviewedNext.data.candidateTakeId, confirm: true,
    });
    expect(accepted).toMatchObject({ ok: true, data: { status: 'occurrence-key-accepted', archiveStatus: 'retained' } });
    const spans = editorialClock(editorProjectStore.getSnapshot()!.project).spans;
    expect(spans[0]!.shot.layers.find(row => row.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys.map(k => k.timeMs))
      .toEqual([0, 375, 708, 958]);
    expect(spans[1]!.shot.layers.find(row => row.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys.map(k => [k.timeMs, k.value]))
      .toEqual([[0, 240], [375, 280], [792, 341], [958, 372]]);
    expect(spans[1]!.shot.timelineEvents.find(event => event.id === exprEventId)).toMatchObject({ startMs: 458 });
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(liveBefore);
  } finally {
    client.stop(); wire.stop(); editorProjectStore.clear(); await rm(dir, { recursive: true, force: true });
  }
});

it('prepares exact named wardrobe variants on shared actors and preserves accepted scene/member locks across two native grid rounds', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'arsenal-wardrobe-grid-'));
  const root = path.join(dir, 'crowd.pandastage'), projects = new ProjectService();
  const created = await projects.create(root, { name: '群演换装' });
  const fixture = buildProject(), actor = fixture.characters[0]!;
  if (actor.mode !== 'single-image') throw Error('fixture');
  const skinIds = [randomUUID(), randomUUID()], altIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const portraitIds = new Set<string>([IDS.assetChar, ...altIds.slice(0, 2)]);
  const assets = await Promise.all([...fixture.assets, ...altIds.map((id, i) => ({
    ...fixture.assets[0]!, id, name: '素材' + i, relativePath: 'variant-' + i + '.png', ...(i >= 4 && { usage: 'background' as const }),
  }))].map(async (asset, index) => {
    const size = portraitIds.has(asset.id) ? 640 : 1;
    const pixels=new Uint8Array(size*size*4);
    for(let at=0;at<pixels.length;at+=4) pixels.set([21+index,30,40,255],at);
    const bytes = encodeRgbaPng({ width: size, height: size, data: pixels });
    const relativePath = 'assets/' + asset.relativePath;
    await writeFile(path.join(root, relativePath), bytes);
    return { ...asset, width: size, height: size, relativePath, sha256: createHash('sha256').update(bytes).digest('hex') };
  }));
  const second = randomUUID(), third = randomUUID(), shadow = randomUUID(), shot = fixture.shots[0]!, original = shot.layers.find(row => row.id === IDS.layerChar)!;
  const rig = buildBoneFixture(1), rigActor = rig.project.characters.find(row=>row.id===rig.characterId)!;
  if(rigActor.mode!=='adaptive-parts') throw Error('expected adaptive fixture');
  const rigPart=rigActor.parts[0]!, rigLayer=rig.project.shots[0]!.layers.find(row=>row.id===rig.layerId)!;
  const rigSkins=[randomUUID(),randomUUID()], framing={width:640,height:640,scale:1,offsetX:0,offsetY:0};
  const project = ProjectSchema.parse({ ...fixture, id: created.project.id, assets,
    characters: [{ ...actor, skins: skinIds.map((id,i) => ({ id, name: '阵营衣着' + i,
      whole: { assetId: altIds[i]!, framing: { width: 640, height: 640, scale: 1, offsetX: 0, offsetY: 0 } },
      expressionImages: { [IDS.expressionNormal]: altIds[i]! } })) },
      { ...rigActor, skins:rigSkins.map((id,i)=>({id,name:'绑定换装'+i,partImages:{[rigPart.partId]:{
        kind:'image',assetId:altIds[i]!,imageMapping:rigPart.imageMapping,
      }}})) }],
    voiceProfiles:[...fixture.voiceProfiles,...rig.project.voiceProfiles.filter(row=>!fixture.voiceProfiles.some(prior=>prior.id===row.id))],
    shots: [{ ...shot, layers: [...shot.layers,
      { ...original, id: second, name: '远景甲', x: 100, zIndex: 3 },
      { ...original, id: third, name: '远景乙保留原时间轴', x: 200, zIndex: 4 },
      { ...original,id:shadow,name:'私有精修覆盖',zIndex:5,characterAppearance:{whole:{assetId:IDS.assetChar,framing},expressionImages:{[IDS.expressionNormal]:IDS.assetChar}} },
      { ...rigLayer,zIndex:6,characterAppearance:{rigless:{assetId:IDS.assetChar,framing}} }],
      timelineEvents: [{ id: randomUUID(), type: 'character-skin', layerId: third, skinId: skinIds[0], startMs: 250, endMs: 250 }] }] });
  await projects.save(root, project);
  editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
  const initial = editorProjectStore.getSnapshot()!, instanceId = editorProjectStore.getProjectInstanceId()!;
  let shown: Project | undefined;
  const wire = await openWire(dir, request => {
    const result = executeDesktopAutomation(request, candidate => { shown = candidate; return true; });
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    return result;
  }, undefined, () => true, currentRoot => currentRoot === root ? {
    ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId()!, dirty: false,
  } : null);
  const client = startClient(wire.file), session = { sessionId: wire.sessionId, projectId: initial.project.id, instanceId };
  const run = async (action: object) => (await client.send({ name: 'rehearsal', session, action })).result as DesktopAutomationResult;
  const layer = (p: Project,id: string) => p.shots[0]!.layers.find(row => row.id === id)!;
  const assetAt = (p: Project,id: string) => buildStageRenderModel(p, evaluateExportShotAtTime(p,p.shots[0]!,0),
    Object.fromEntries(p.assets.map(asset=>[asset.id,asset.relativePath]))).layers.find(row=>row.id===id)?.parts[0]?.asset.id;
  const axis = (layerId: string) => ({ kind: 'casting-skin', label: '衣着', shotId: IDS.shot, layerId,
    characterId: actor.id, values: skinIds });
  const lock = (id: string) => [{field:'shots'},{id:IDS.shot},{field:'layers'},{id}];
  const start = async (axes: object[], lockedPaths?: object[][]) => {
    const setId = randomUUID(), revision = editorProjectStore.getSnapshot()!.revision;
    const admitted = await run({ kind:'start-batch', planId:setId, expectedRevision:revision, goal:'少量阵营候选',
      shotIds:[IDS.shot], grid:{version:1,labelPrefix:'群演',axes}, ...(lockedPaths && {lockedPaths}) });
    expect(admitted, JSON.stringify(admitted)).toMatchObject({ ok:true, data:{ mediaEvidence:'actual-file-digests' } });
    const page = await run({kind:'batch-status',setId});
    if (!page.ok) throw Error(page.message);
    const rows = page.data.rows as {id:string;gridRow:{parameters:{label:string;value:string}[]}}[];
    const advanced = await run({kind:'batch-advance',setId,expectedRevision:revision,candidateIds:rows.map(row=>row.id)});
    return {setId, revision, rows, advanced};
  };
  try {
    const sceneAxis = {kind:'artwork-source',label:'背景',shotId:IDS.shot,layerId:IDS.layerBg,sceneBackground:true,
      originalAssetId:IDS.assetBg,values:altIds.slice(4)};
    const first = await start([axis(IDS.layerChar), {kind:'artwork-source',label:'场景陈设',shotId:IDS.shot,layerId:IDS.layerAsset,
      originalAssetId:IDS.assetBg,values:altIds.slice(2,4)}, sceneAxis]);
    expect(first.advanced, JSON.stringify(first.advanced)).toMatchObject({ok:true,data:{ready:8}});
    const firstStatus = await run({kind:'batch-status',setId:first.setId});
    if (!firstStatus.ok) throw Error(firstStatus.message);
    const beforeReleased = (firstStatus.data.rows as {id:string;producerVersion:string;gridRow:unknown}[])[0]!;
    expect(beforeReleased.producerVersion).toMatch(/^[a-f0-9]{64}$/u);
    expect(await run({kind:'release',setId:first.setId,candidateId:beforeReleased.id})).toMatchObject({ok:true});
    expect(await run({kind:'batch-rebuild',setId:first.setId,expectedRevision:first.revision,
      expectedBaseline:firstStatus.data.baselineDigest,number:1})).toMatchObject({ok:true,data:{rows:[expect.objectContaining({
        gridRow:beforeReleased.gridRow,producerVersion:beforeReleased.producerVersion,status:'ready',
      })]}});
    const rebuiltStatus=await run({kind:'batch-status',setId:first.setId});
    if(!rebuiltStatus.ok) throw Error(rebuiltStatus.message);
    const picked=(rebuiltStatus.data.rows as {id:string}[])[0]!;
    expect(picked.id).not.toBe(beforeReleased.id);
    expect(await run({kind:'preview',setId:first.setId,candidateId:picked.id,shotId:IDS.shot})).toMatchObject({ok:true});
    expect(layer(shown!,IDS.layerChar).characterAppearance?.skinId).toBe(skinIds[0]);
    expect(assetAt(shown!,IDS.layerChar)).toBe(altIds[0]);
    expect(assetAt(shown!,second)).toBe(assetAt(initial.project,second));
    expect(layer(shown!,second)).toEqual(layer(initial.project,second));
    expect(layer(shown!,third)).toEqual(layer(initial.project,third));
    expect(shown!.characters).toEqual(initial.project.characters);
    expect(assetAt(shown!,IDS.layerBg)).toBe(altIds[4]);
    expect(shown!.shots[0]!.camera).toEqual(initial.project.shots[0]!.camera);
    expect(layer(shown!,IDS.layerBg)).toEqual({...layer(initial.project,IDS.layerBg),source:{kind:'asset',assetId:altIds[4]}});
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    for (const selectedAssetId of [altIds[0], altIds[4]]) {
      const selectedFile = path.join(root,assets.find(row=>row.id===selectedAssetId)!.relativePath), bytes = await readFile(selectedFile);
      await writeFile(selectedFile, encodeRgbaPng({width:1,height:1,data:Uint8Array.of(250,1,2,255)}));
      expect(await run({kind:'confirm',setId:first.setId,candidateId:picked.id,expectedRevision:first.revision})).toMatchObject({ok:false,code:'REVISION_CONFLICT'});
      expect(editorProjectStore.getSnapshot()).toBe(initial);
      await writeFile(selectedFile,bytes);
    }
    expect(await run({kind:'confirm',setId:first.setId,candidateId:picked.id,expectedRevision:first.revision})).toMatchObject({ok:true,data:{changed:true}});
    const accepted = editorProjectStore.getSnapshot()!;
    await run({kind:'release',setId:first.setId});
    const next = await start([axis(second)],[lock(IDS.layerChar),lock(IDS.layerAsset),lock(IDS.layerBg)]);
    expect(next.advanced, JSON.stringify(next.advanced)).toMatchObject({ok:true,data:{ready:2}});
    const pickedNext = next.rows[1]!;
    const ready = await run({kind:'batch-status',setId:next.setId});
    expect(ready).toMatchObject({ok:true,data:{rows:expect.arrayContaining([expect.objectContaining({id:pickedNext.id,producerVersion:expect.stringMatching(/^[a-f0-9]{64}$/)})])}});
    expect(await run({kind:'preview',setId:next.setId,candidateId:pickedNext.id,shotId:IDS.shot})).toMatchObject({ok:true});
    expect(layer(shown!,IDS.layerChar)).toEqual(layer(accepted.project,IDS.layerChar));
    expect(layer(shown!,IDS.layerAsset)).toEqual(layer(accepted.project,IDS.layerAsset));
    expect(layer(shown!,IDS.layerBg)).toEqual(layer(accepted.project,IDS.layerBg));
    expect(assetAt(shown!,IDS.layerBg)).toBe(altIds[4]);
    expect(layer(shown!,second).characterAppearance?.skinId).toBe(skinIds[1]);
    expect(assetAt(shown!,second)).toBe(altIds[1]);
    expect(assetAt(shown!,IDS.layerChar)).toBe(altIds[0]);
    expect(layer(shown!,second).source).toEqual(layer(initial.project,second).source);
    expect(layer(shown!,third)).toEqual(layer(accepted.project,third));
    expect(shown!.characters).toEqual(initial.project.characters);
    expect(shown!.shots[0]!.timelineEvents).toEqual(initial.project.shots[0]!.timelineEvents);
    expect(await run({kind:'confirm',setId:next.setId,candidateId:pickedNext.id,expectedRevision:next.revision})).toMatchObject({ok:true,data:{changed:true}});
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    const final=editorProjectStore.getSnapshot()!.project;
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(accepted.project.shots);
    expect(editorProjectStore.redo()).toBe(true);
    await projects.save(root,final);
    expect((await projects.openReadOnly(root)).project.shots).toEqual(final.shots);
    await run({kind:'release',setId:next.setId});
    const privateGuard=await start([axis(shadow)]);
    expect(privateGuard.advanced,JSON.stringify(privateGuard.advanced)).toMatchObject({ok:true,data:{ready:0,failed:2}});
    await run({kind:'release',setId:privateGuard.setId});
    const riglessGuard=await start([{kind:'casting-skin',label:'无骨架造型',shotId:IDS.shot,layerId:rig.layerId,characterId:rig.characterId,values:rigSkins}]);
    expect(riglessGuard.advanced,JSON.stringify(riglessGuard.advanced)).toMatchObject({ok:true,data:{ready:0,failed:2}});
    expect(await run({kind:'confirm',setId:riglessGuard.setId,candidateId:riglessGuard.rows[0]!.id,expectedRevision:riglessGuard.revision})).toMatchObject({ok:false});
    await run({kind:'release',setId:riglessGuard.setId});
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(final.shots);
    const eventGuard = await start([axis(third)]);
    expect(eventGuard.advanced).toMatchObject({ok:true,data:{ready:0,failed:2}});
    await run({kind:'release',setId:eventGuard.setId});
    const blocked = await start([axis(IDS.layerChar)],[lock(IDS.layerChar)]);
    expect(blocked.advanced).toMatchObject({ok:true,data:{failed:1}});
    await run({kind:'release',setId:blocked.setId});
    const sceneLocked = await start([{...sceneAxis,originalAssetId:altIds[4],values:[altIds[5],IDS.assetBg]}],[lock(IDS.layerBg)]);
    expect(sceneLocked.advanced).toMatchObject({ok:true,data:{failed:2}});
    await run({kind:'release',setId:sceneLocked.setId});
    const wrongTarget = await start([{...sceneAxis,layerId:IDS.layerAsset,originalAssetId:altIds[2]}]);
    expect(wrongTarget.advanced).toMatchObject({ok:true,data:{failed:2}});
    await run({kind:'release',setId:wrongTarget.setId});
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(final.shots);
    for(const row of assets) expect(createHash('sha256').update(await readFile(path.join(root,row.relativePath))).digest('hex')).toBe(row.sha256);
  } finally { client.stop(); wire.stop(); editorProjectStore.clear(); await rm(dir,{recursive:true,force:true}); }
});

it('protects a live gesture, keeps redo across pending rehearsal and limits correction to the last edit on its own stream', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-history-'));
  const project = new ShotService().duplicate(buildProject(), IDS.shot);
  project.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)!.depth = 0;
  const sibling = project.shots.find(row => row.id !== IDS.shot)!;
  editorProjectStore.open(dir, project);
  const history = editorProjectStore.history;
  const wire = await openWire(dir, request => executeDesktopAutomation(request, () => false));
  const client = startClient(wire.file), peer = startClient(wire.file);
  const session = { projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId(), sessionId: wire.sessionId };
  const send = async (command: object, sender = client) => (await sender.send({ ...command, session })).result;
  const rename = (title: string) => ({ name: 'shot.rename', title, shotId: sibling.id });
  const revision = () => editorProjectStore.getSnapshot()!.revision;
  try {
    editorProjectStore.editProject(current => ({ ...current, name: '导演初稿' }), '改名');
    shotStore.select(IDS.shot);
    selectionStore.select(IDS.layerChar);
    const drag = opacityPreviewStore.begin(IDS.layerChar)!;
    expect(drag.setOpacity(0.4)).toBe(true);
    const key = { name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerChar,
      edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': -120 } } };
    expect(await send({ ...key, expectedRevision: revision() })).toMatchObject({ ok: false, message: expect.stringContaining('试调') });
    const edited = await send({ ...rename('独立编辑'), expectedRevision: revision() });
    expect(edited).toMatchObject({ ok: true, data: { changed: true, correctionId: expect.any(String) } });
    expect(drag.setOpacity(0.6)).toBe(true);
    drag.cancel();
    expect(history.origin('undo')).toBe('自动化');
    const correct = { name: 'undo', correctionOf: edited.data.correctionId };
    expect(await send(correct, peer)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(await send(correct)).toMatchObject({ ok: true, data: { changed: true } });
    expect(history.origin('undo')).toBe('导演');
    expect(history.origin('redo')).toBe('自动化');
    expect(await send({ ...rename('保住重做'), expectedRevision: revision() })).toMatchObject({
      ok: false, message: expect.stringContaining('比较历史'),
    });
    expect(history.getSnapshot().redoCount).toBe(1);
    expect(await send(correct)).toMatchObject({ ok: false });
    const rehearse = (action: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId: wire.sessionId, deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { name: 'rehearsal', session, action },
    }), () => false);
    const start = rehearse({ kind: 'start', expectedRevision: revision(), goal: '测试', shotIds: [IDS.shot],
      variants: ['A', 'B'].map(title => ({ label: title, operations: [{ ...rename(title), shotId: IDS.shot }] })) });
    if (!start.ok) throw Error(start.message);
    const confirm = () => rehearse({ kind: 'confirm', expectedRevision: revision(), setId: start.data.setId,
      candidateId: (start.data.candidates as {id: string}[])[0]!.id });
    expect(confirm()).toMatchObject({ ok: false, message: expect.stringContaining('比较历史') });
    expect(editorProjectStore.redo()).toBe(true);
    expect(confirm()).toMatchObject({ ok: true, data: { changed: true } });
    expect(editorProjectStore.getSnapshot()!.project.shots.find(shot => shot.id === sibling.id)?.name).toBe('独立编辑');
    expect(history.getSnapshot()).toMatchObject({ undoCount: 3, redoCount: 0 });
    expect(editorProjectStore.undo(true)).toBe(true);
    expect(await send({ ...rename('导演比较中'), expectedRevision: revision() })).toMatchObject({
      ok: false, message: expect.stringContaining('比较历史'),
    });
    expect(editorProjectStore.redo()).toBe(true);
    expect(await send({ name: 'undo' })).toMatchObject({ ok: true, data: { changed: true } });
    expect(history.getSnapshot().redoCount).toBe(1);
    const next = await send({ ...rename('二次编辑'), expectedRevision: revision() });
    expect(next).toMatchObject({ ok: true, data: { changed: true } });
    expect(history.getSnapshot().redoCount).toBe(0);
    editorProjectStore.editProject(current => ({ ...current, name: '导演精修' }), '改名');
    expect(await send({ name: 'undo', correctionOf: next.data.correctionId })).toMatchObject({ ok: false });
    expect(editorProjectStore.getSnapshot()!.project.name).toBe('导演精修');
  } finally {
    client.stop();
    peer.stop();
    wire.stop();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
