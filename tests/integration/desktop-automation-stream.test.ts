import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from '../unit/domain/testProject';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { DesktopAutomationRendererRequestSchema, type DesktopAutomationRendererRequest, type DesktopAutomationResult } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';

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

async function openWire(dir: string, dispatch: (request: DesktopAutomationRendererRequest) => DesktopAutomationResult | undefined) {
  const prior = await readdir(dir);
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 3 };
  const sender = { id: 7, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const result = dispatch(request);
    if (result) ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
  } };
  const stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: path.resolve('scripts/panda-live.cjs'),
    userData: dir, appVersion: 'stream-test', getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  const filename = (await readdir(dir)).find(file => !prior.includes(file))!;
  return { stop, file: path.join(dir, filename), sessionId: filename.slice('desktop-automation-'.length, -'.json'.length) };
}

function startClient(file: string) {
  const child = spawn(process.execPath, [path.resolve('scripts/panda-live.cjs'), '--session-file', file, 'stream'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    async send(command: object, useBoundProject = false, timings = false) {
      const id = randomUUID();
      child.stdin.write(JSON.stringify({ id, command, useBoundProject, timings }) + '\n');
      const line = await lines.next();
      if (line.done) throw new Error('CLI closed before returning the response.');
      const response = JSON.parse(line.value);
      expect(response.id).toBe(id);
      return response;
    },
    stop: () => child.kill(),
  };
}

it('binds native rehearsal start, derive, compare, confirm, and extract over the real dispatch contract', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-rehearsal-'));
  const project = buildProject();
  project.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)!.depth = 0;
  editorProjectStore.open('stream-rehearsal.pandastage', project);
  const instanceId = editorProjectStore.getProjectInstanceId()!;
  const projectId = project.id;
  const before = editorProjectStore.getSnapshot()!;
  const wire = await openWire(dir, request => executeDesktopAutomation(request, () => false));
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
      .toMatchObject({ ok: true, data: { revision: before.revision + 1 } });
    expect((await send({ kind: 'extract-motion', setId, candidateId: motion.id, shotId: IDS.shot, layerId: IDS.layerChar,
      startMs: 0, endMs: 500, title: '退一步' })).result).toMatchObject({ ok: true, data: { revision: before.revision + 2 } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    expect(editorProjectStore.getSnapshot()?.project.shots[0]?.name).toBe('B');
  } finally {
    client.stop();
    wire.stop();
    editorProjectStore.clear();
    await rm(dir, { force: true, recursive: true });
  }
});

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
      if (!request.endsWith('\n')) return;
      const frame = JSON.parse(request);
      seen.push(frame.command.name);
      const result = { ok: true, data: { session: { sessionId, projectId, instanceId: 1 },
        revision: frame.command.name === 'shot.rename' ? 5 : 4 } };
      // A network endpoint retiring an idle connection does not change its credential or Project.
      socket.end(JSON.stringify({ id: frame.stream.id, result }) + '\n');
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
