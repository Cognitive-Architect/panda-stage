import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { DialogueService, ProjectSchema } from '../../src/domain';
import { planScriptPerformance } from '../../src/domain/scene/scriptPerformancePlanner';
import { captureGenesisScriptSource } from '../../src/domain/scene/genesisScriptUpdate';
import { observeDirectorRootTrackEvidence, observeDirectorUnitTarget } from '../../src/domain/services/observeDirectorUnitTarget';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { editShotApproval } from '../../src/domain/services/ShotFinalService';
import { capturePortableProductionProgress, claimPortableProductionUnit, createProductionRecoveryStore, productionCopyProof, productionRevisionBaseline, productionRoot, productionRestartState, recoveryAliasesExist,
  verifyProductionRecoveryProof } from '../../src/main/ipc/desktop-automation-production-recovery';
import { createDirectorReviewStore } from '../../src/main/ipc/desktop-automation-director';
import { createDesktopExportJobs } from '../../src/main/ipc/desktop-automation-export';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { LocalDialogueRecognition } from '../../src/main/services/LocalDialogueRecognition';
import { ProjectService } from '../../src/main/services/ProjectService';
import { publishPortableProjectSeal, sealPortableProject } from '../../src/main/services/portable-project-seal';
import { portableRootKeyScope, portableTargetOperationId } from '../../src/main/services/portable-production-continuation';
import { applyDesktopLayerKeyframe } from '../../src/renderer/shell/desktopAutomationLayerKeyframe';
import { executeDesktopAutomation, summarizeScriptPlan } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema, type DesktopAutomationRendererRequest, type DesktopAutomationResult } from '../../src/shared/desktop-automation-api';
import { ProductionScriptSchema } from '../../src/shared/structured-script-input';
import { DirectorUnitRevisionSchema } from '../../src/shared/desktop-automation-revision-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { buildProject, IDS } from '../unit/domain/testProject';

async function openRecoveryWire(dir: string, projectId: string, hooks: {
  beforeApply?: (goal: string) => boolean;
  afterApply?: (apply: { goal: string; requestId: string }) => Promise<boolean>;
  staleSnapshot?: () => boolean;
  executeScript?: (command: Extract<DesktopAutomationRendererRequest['command'], { name: 'script.apply' }>) => DesktopAutomationResult;
  afterScript?: () => Promise<void>;
  exportJobs?: ReturnType<typeof createDesktopExportJobs>;
  localDialogueRecognition?: LocalDialogueRecognition;
  projects?: ProjectService;
} = {}) {
  const ipc = new EventEmitter() as EventEmitter & Pick<IpcMain, 'handle' | 'removeHandler'>;
  const handlers = new Map<string, (event: unknown, value: unknown) => Promise<DesktopAutomationResult>>();
  ipc.handle = (channel, handler) => { handlers.set(channel, handler as typeof handlers extends Map<string, infer H> ? H : never); };
  ipc.removeHandler = () => undefined;
  const senderFrame = { routingId: 3 };
  const readSnapshot = () => ({ ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId() });
  let tracked = readSnapshot();
  const sender = { id: 7, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const goal = request.command.name === 'director.unit.apply' ? request.command.revision.goal : undefined;
    if (goal && hooks.beforeApply?.(goal) === false) return;
    const result = request.command.name === 'script.apply' && hooks.executeScript
      ? hooks.executeScript(request.command) : executeDesktopAutomation(request, () => false);
    if (request.command.name === 'query' && result.ok) {
      if (request.captureProductionBaseline && !hooks.staleSnapshot?.()) tracked = readSnapshot();
      result.data.desktopAvailability = {
        hasProject: true, dirty: editorProjectStore.getSnapshot()?.dirty === true, paused: false, busy: false, navigationBlocked: false,
        lifecycleAvailable: true, visualAvailable: true,
      };
    }
    const respond = () => ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    if (goal && hooks.afterApply) {
      void hooks.afterApply({ goal, requestId: request.requestId }).then(send => { if (send) respond(); });
    } else if (request.command.name === 'script.apply' && hooks.afterScript) {
      void hooks.afterScript().then(respond);
    } else respond();
  } };
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: path.resolve('scripts/panda-live.cjs'),
    userData: dir, appVersion: 'test', getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
    exportJobs: hooks.exportJobs, localDialogueRecognition: hooks.localDialogueRecognition,
    ...(hooks.projects && { seriesTemplates: { projects: hooks.projects, snapshot: projectRoot => tracked.projectRoot === projectRoot ? tracked : null } }),
    readLiveProjectSnapshot: projectRoot => tracked.projectRoot === projectRoot ? tracked : null });
  const descriptor = (await readdir(dir)).find(file => file.startsWith('desktop-automation-'))!;
  const run = await desktopAutomationSocket(path.join(dir, descriptor));
  const { data } = await run('session.info');
  const session = () => ({ sessionId: data.sessionId, projectId, instanceId: editorProjectStore.getProjectInstanceId() });
  return { close, run, session, descriptor: path.join(dir, descriptor), guiHandoff: (value: unknown) => handlers.get(IPC_CHANNELS.DESKTOP_AUTOMATION_PROJECT_HANDOFF)!({ sender, senderFrame }, value) };
}
const revisionUnit = (id: string, target: object, value: string | number, dependsOn?: string[]) => ({
  id, dependsOn, revise: { goal: id, shotId: IDS.shot, target, select: 'first',
    candidates: [{ id: 'first', value }], budget: { maxCandidates: 1, maxPlanningMs: 5000 } },
});
const rootXAt = (timeMs: number) => ({ kind: 'root-key', layerId: IDS.layerAsset, timeMs, property: 'transform.offsetX' });

it.each([['file', false], ['file', true], ['stdin', false], ['stdin', true], ['stream', false], ['stream', true]] as const)(
  'submits and reconnects the same multibyte production manifest through %s (durable=%s)', async (mode, durable) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-staged-production-'));
    const projects = new ProjectService();
    let wire: Awaited<ReturnType<typeof openRecoveryWire>> | undefined;
    let stream: ChildProcessWithoutNullStreams | undefined;
    try {
      const { projectRoot: root, project } = await projects.create(path.join(dir, 'episode.pandastage'), { name: '正式制作' });
      editorProjectStore.open(root, project);
      const operationId = randomUUID();
      const long = '镜头：长稿\n时长：3000ms\n对白：\n' +
        Array.from({ length: 7 }, (_, n) => '旁白：第' + n + '句' + '长'.repeat(3500)).join('\n');
      const plan = { units: [{ id: 'one', script: long, shotAliases: { scene: 1 } }] };
      const dispatched: unknown[] = [];
      wire = await openRecoveryWire(dir, project.id, {
        executeScript: command => {
          dispatched.push(command.script);
          const parsed = planScriptPerformance(editorProjectStore.getSnapshot()!.project, command.script as string);
          const next = captureGenesisScriptSource(parsed);
          if (!next) throw Error('Expected a formal script candidate.');
          editorProjectStore.updateProject(next, '正式实例');
          return { ok: true, data: { revision: editorProjectStore.getSnapshot()!.revision, changed: true,
            createdShotIds: parsed.createdShotIds, blocks: summarizeScriptPlan(parsed).blocks } };
        },
        afterScript: async () => { await projects.save(root, editorProjectStore.getSnapshot()!.project); },
      });
      const input = { operationId, session: wire.session(), expectedRevision: 0, script: plan,
        ...(durable ? { durable: true } : {}) };
      expect(Buffer.byteLength(JSON.stringify(input))).toBeGreaterThan(64 * 1024);
      const args = [path.resolve('scripts/panda-live.cjs'), '--session-file', wire.descriptor];
      const file = path.join(dir, 'production.json');
      await writeFile(file, '\uFEFF' + JSON.stringify(input));
      async function submit() {
        if (mode === 'file') {
          return JSON.parse((await promisify(execFile)(process.execPath, [...args, 'production.submit', '--params-file', file])).stdout);
        }
        stream = spawn(process.execPath, [...args, ...(mode === 'stdin' ? ['production.submit', '-'] : ['stream'])]);
        const lines = createInterface({ input: stream.stdout })[Symbol.asyncIterator]();
        if (mode === 'stdin') {
          const bytes = Buffer.from('\uFEFF' + JSON.stringify(input));
          const split = bytes.indexOf(Buffer.from('长稿')) + 1;
          stream.stdin.write(bytes.subarray(0, split));
          stream.stdin.end(bytes.subarray(split));
        } else {
          stream.stdin.end(JSON.stringify({ id: 'large', command: { ...input, name: 'production.submit' } }) + '\n');
        }
        const line = await lines.next();
        if (line.done) throw Error('Stream ended before correlated submission receipt.');
        const reply = JSON.parse(line.value);
        if (mode === 'stream') expect(reply.id).toBe('large');
        await new Promise<void>(resolve => {
          if (stream!.exitCode !== null) resolve();
          else stream!.once('exit', () => resolve());
        });
        return mode === 'stream' ? reply.result : reply;
      }
      expect(await submit()).toMatchObject({ ok: true });
      const identity = { operationId, session: wire.session() };
      await expect.poll(async () => (await wire!.run('production.status', identity)).data.status).toBe('completed');
      const settled = await wire.run('production.status', identity);
      const shotId = editorProjectStore.getSnapshot()!.project.shots.find(shot => shot.name === '长稿')!.id;
      expect(settled.data.steps).toMatchObject([{ id: 'one', status: 'succeeded', shotIds: [shotId], shotAliases: { scene: shotId } }]);
      expect(await submit()).toMatchObject({ ok: true, data: { status: 'completed' } });
      await expect(wire.run('production.submit', { ...input, script: { staged: '0'.repeat(64) } }))
        .rejects.toMatchObject({ stdout: expect.stringContaining('INVALID_REQUEST') });
      expect(dispatched).toEqual([long]);
      expect(editorProjectStore.getSnapshot()!.revision).toBe(1);
      expect(editorProjectStore.getSnapshot()!.project.shots.filter(shot => shot.name === '长稿')).toHaveLength(1);
      if (durable) {
        wire.close();
        editorProjectStore.clear();
        editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
        wire = await openRecoveryWire(dir, project.id);
        const historical = await wire.run('production.status', { operationId, session: wire.session() });
        expect(historical.data).toMatchObject({ operationId, durable: true, units: [{ id: 'one', state: 'verified' }] });
        expect(editorProjectStore.getSnapshot()!.project.shots.find(shot => shot.name === '长稿')?.id).toBe(shotId);
      }
    } finally {
      stream?.kill();
      wire?.close();
      editorProjectStore.clear();
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

it.each(['file', 'stdin'] as const)('rejects malformed UTF-8 production parameters from %s before any wire request', async mode => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-invalid-encoding-'));
  const commands: unknown[] = [];
  const server = createServer(socket => {
    let request = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      request += chunk;
      if (!request.endsWith('\n')) return;
      const { command } = JSON.parse(request);
      commands.push(command.name);
      socket.end(JSON.stringify({ ok: true, data: { status: 'ready' } }) + '\n');
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Expected local CLI fixture port.');
    const descriptor = path.join(dir, 'desktop.json');
    await writeFile(descriptor, JSON.stringify({ protocol: 1, port: address.port, credential: 'e'.repeat(64) }));
    const input = Buffer.from(JSON.stringify({ operationId: randomUUID(),
      session: { sessionId: randomUUID(), projectId: randomUUID(), instanceId: 1 },
      expectedRevision: 0, durable: true,
      script: { units: [{ id: 'one', script: '镜头：藏字\n' + '长'.repeat(24_000) }] },
    }));
    // Replace the middle byte of a valid CJK code point; a lossy decoder
    // would still return syntactically valid JSON with changed dialogue.
    input[input.indexOf(Buffer.from('藏')) + 1] = 0xff;
    expect(input.length).toBeGreaterThan(64 * 1024);
    expect(JSON.parse(input.toString('utf8')).script.units[0].script).toContain('�');
    const file = path.join(dir, 'malformed.json');
    await writeFile(file, input);
    const cli = spawn(process.execPath, [path.resolve('scripts/panda-live.cjs'), '--session-file', descriptor, 'production.submit',
      ...(mode === 'file' ? ['--params-file', file] : ['-'])]);
    // Preserve raw bytes across the child process's stdio boundary.
    if (mode === 'stdin') cli.stdin.end(input);
    else cli.stdin.end();
    const output: Buffer[] = [];
    cli.stdout.on('data', data => output.push(Buffer.from(data)));
    const exit = await new Promise<number | null>((resolve, reject) => {
      cli.once('error', reject);
      cli.once('close', resolve);
    });
    expect(exit).toBe(1);
    expect(JSON.parse(Buffer.concat(output).toString('utf8'))).toMatchObject({
      ok: false, code: 'CLI_ERROR', message: expect.stringContaining('UTF-8'),
    });
    expect(commands).toEqual([]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

it('plans and applies a large editor sheet through file and stream without a second edit on reconnect', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-editor-sheet-'));
  const original = captureGenesisScriptSource(planScriptPerformance({ ...buildProject(), shots: [] }, '镜头：开场\n时长：2000ms'))!;
  editorProjectStore.open(path.join(dir, 'episode.pandastage'), original);
  const wire = await openRecoveryWire(dir, original.id);
  try {
    const source = original.genesisScriptSources![0]!;
    const sheet = { version: 2, source: { key: 'ep', version: '2' }, operation: 'update',
      productionMode: 'draft', expectedSourceOperationId: null, update: { sourceId: source.id },
      authorizationRefs: [], deliveryChecks: [], shots: [{ key: 'first', fidelity: 'script-cast',
        targetShotId: original.shots[0]!.id, script: '镜头：清晨\n时长：2000ms',
        requirements: Array.from({ length: 15 }, (_, i) => ({
          key: 'note' + i, kind: 'camera', required: false, detail: '镜头说明'.repeat(400),
        })) }] };
    const args = [path.resolve('scripts/panda-live.cjs'), '--session-file', wire.descriptor];
    const run = async (mode: 'plan' | 'apply', input: 'file' | 'stream', name = 'episode.compile') => {
      const params = { session: wire.session(), expectedRevision: editorProjectStore.getSnapshot()!.revision, mode, sheet };
      expect(Buffer.byteLength(JSON.stringify(params))).toBeGreaterThan(64 * 1024);
      if (input === 'file') {
        const file = path.join(dir, 'params.json');
        await writeFile(file, JSON.stringify(params));
        return JSON.parse((await promisify(execFile)(process.execPath, [...args, name, '--params-file', file])).stdout);
      }
      const client = spawn(process.execPath, [...args, 'stream']);
      const lines = createInterface({ input: client.stdout })[Symbol.asyncIterator]();
      client.stdin.end(JSON.stringify({ id: mode, command: { ...params, name } }) + '\n');
      const answer = JSON.parse((await lines.next()).value);
      expect(answer.id).toBe(mode);
      return answer.result;
    };
    for (const input of ['file', 'stream'] as const) {
      expect(await run('plan', input, 'episode.patch')).toMatchObject({ ok: true, data: { status: 'planned', changed: false } });
      expect(await run('plan', input)).toMatchObject({ ok: true, data: { status: 'planned', changed: false, executionSupported: true } });
      expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
    }
    // A preview upload must never authorize an edit, even when its contents
    // are a valid update and the caller controls both the bytes and the digest.
    const session = wire.session();
    const scope = { ...session, purpose: 'episode.compile.plan', expectedRevision: 0 };
    const small = { ...sheet, shots: sheet.shots.map(shot => ({ ...shot, requirements: [] })) };
    const upload = async (mode: 'plan' | 'apply') => {
      const bytes = Buffer.from(JSON.stringify({ name: 'episode.compile', mode, session, expectedRevision: 0, sheet: small }));
      const ticket = { session: scope, operationId: randomUUID(), digest: createHash('sha256').update(bytes).digest('hex') };
      await wire.run('production.stage', { ...ticket, index: 0, count: 1, chunk: bytes.toString('base64') });
      return { ...ticket, mode: 'staged' };
    };
    const reject = (ticket: object) => expect(wire.run('episode.compile', ticket))
      .rejects.toMatchObject({ stdout: expect.stringContaining('INVALID_REQUEST') });
    await reject(await upload('apply'));
    const preview = await upload('plan');
    for (const alternate of [{ purpose: 'episode.compile.apply' }, { expectedRevision: 1 },
      { instanceId: 9999 }, { projectId: randomUUID() }]) {
      await reject({ ...preview, session: { ...scope, ...alternate } });
    }
    expect(await wire.run('episode.compile', preview)).toMatchObject({ data: { status: 'planned', changed: false } });
    await reject(preview);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
    const stale = await upload('plan');
    expect(await run('apply', 'stream')).toMatchObject({ ok: true, data: { status: 'applied', impact: { writtenShots: 1 } } });
    await expect(wire.run('episode.compile', stale)).rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });
    expect(await run('apply', 'file')).toMatchObject({ ok: true, data: { status: 'reused', changed: false } });
    expect(editorProjectStore.getSnapshot()).toMatchObject({ revision: 1,
      project: { shots: [{ id: original.shots[0]!.id, name: '清晨' }] } });
  } finally {
    wire.close();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

it('rejects invalid staged productions before editor admission, with no partial project or durable checkpoint', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-staged-guards-'));
  const projects = new ProjectService();
  let wire: Awaited<ReturnType<typeof openRecoveryWire>> | undefined;
  try {
    const doc = await projects.create(path.join(dir, 'episode.pandastage'), { name: '上传边界' });
    editorProjectStore.open(doc.projectRoot, doc.project);
    let dispatches = 0;
    wire = await openRecoveryWire(dir, doc.project.id, {
      executeScript: () => { dispatches++; return { ok: false, code: 'COMMAND_FAILED', message: 'Unexpected script.' }; },
    });
    const session = wire.session();
    if (session.instanceId === null) throw Error('Expected an open editor instance for the staged production guard.');
    const operationId = randomUUID();
    const script = { units: [{ id: 'one', script: '镜头：多字节' }] };
    const bytes = Buffer.from(JSON.stringify(script));
    const split = bytes.indexOf(Buffer.from('多')) + 1; // Split an actual UTF-8 sequence.
    const digest = createHash('sha256').update(bytes).digest('hex');
    const envelope = { operationId, session, digest, count: 2 };
    const part = (index: number) => ({ ...envelope, index,
      chunk: (index === 0 ? bytes.subarray(0, split) : bytes.subarray(split)).toString('base64') });
    const submit = { session, operationId, expectedRevision: 0, durable: true, script: { staged: digest } };
    const reject = (name: string, params: object, code = 'INVALID_REQUEST') =>
      expect(wire!.run(name, params)).rejects.toMatchObject({ stdout: expect.stringContaining(code) });
    await reject('production.stage', part(1), 'UNAVAILABLE');
    expect(await wire.run('production.stage', part(0))).toMatchObject({ data: { received: 1 } });
    await reject('production.submit', submit); // incomplete
    await reject('production.submit', { ...submit, script }); // staged ID may not change to inline
    await reject('production.stage', { ...part(1), session: { ...session, instanceId: session.instanceId + 1 } });
    await reject('production.stage', { ...part(1), session: { ...session, sessionId: randomUUID() } }, 'STALE_SESSION');
    await reject('production.stage', { ...part(0), chunk: Buffer.from('different').toString('base64') });
    const other = randomUUID();
    const wrong = { ...envelope, operationId: other, count: 1, index: 0, digest: 'f'.repeat(64), chunk: bytes.toString('base64') };
    expect(await wire.run('production.stage', wrong)).toMatchObject({ data: { status: 'ready' } });
    await reject('production.submit', { ...submit, operationId: other, script: { staged: wrong.digest } });
    // Complete the original upload, then expire it before admission.
    expect(await wire.run('production.stage', part(1))).toMatchObject({ data: { status: 'ready' } });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000);
    try { await reject('production.submit', submit); } finally { clock.mockRestore(); }
    // Individual chunks inside the wire limit cannot exceed the total upload cap.
    const large = { ...envelope, operationId: randomUUID(), count: 11, chunk: Buffer.alloc(24 * 1024).toString('base64') };
    for (let index = 0; index < 10; index++) await wire.run('production.stage', { ...large, index });
    await reject('production.stage', { ...large, index: 10 });
    expect(dispatches).toBe(0);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
    expect((await projects.openReadOnly(doc.projectRoot)).project).toEqual(doc.project);
    expect(await createProductionRecoveryStore(dir).read(operationId)).toBeNull();
    expect(await createProductionRecoveryStore(dir).read(other)).toBeNull();
  } finally {
    wire?.close();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

it('reopens only the proved outcomes and resumes a pending independent unit without replaying an uncertain write', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-production-restart-'));
  const projects = new ProjectService();
  const roots = await Promise.all(['original', 'different'].map(name => projects.create(path.join(dir, name + '.pandastage'), { name })));
  const [original, second] = roots;
  const root = original!.projectRoot;
  const project = new DialogueService().create({ ...buildProject(), id: original!.project.id }, {
    shotId: IDS.shot, speakerType: 'narrator', text: '原配音', pointTimeMs: 250,
  });
  const dialogueId = project.shots[0]!.dialogues[0]!.id;
  await projects.save(root, project);
  // Same-ID Project copy is not a match. The formal root must also agree.
  await writeFile(path.join(second!.projectRoot, 'project.json'), JSON.stringify(project));
  editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
  let lostAck!: () => void;
  const originalAckLost = new Promise<void>(resolve => { lostAck = resolve; });
  const sent: Array<{ goal: string; requestId: string }> = [];
  let withhold = true;
  const openWire = () => openRecoveryWire(dir, project.id, {
    afterApply: async ({ goal, requestId }) => {
      sent.push({ goal, requestId });
      // Persist through the native writer, then optionally lose the response.
      await projects.save(root, editorProjectStore.getSnapshot()!.project);
      if (goal !== 'lost' || !withhold) return true;
      lostAck();
      return false;
    },
  });
  const unit = (id: string, target: object, value: string, dependsOn?: string[]) => ({
    id, dependsOn, revise: { goal: id, shotId: IDS.shot, target, select: 'first',
      candidates: [{ id: 'first', value }, { id: 'other', value: '备选' }], budget: { maxCandidates: 2, maxPlanningMs: 5000 } },
  });
  const operationId = randomUUID();
  const script = { units: [
    unit('settled', { kind: 'shot-title' }, '已保存'),
    unit('lost', { kind: 'dialogue-text', dialogueId }, '未知回执已经写入', ['settled']),
    unit('dependent', { kind: 'shot-title' }, '不能执行', ['lost']),
    unit('independent', { kind: 'dialogue-text', dialogueId }, '不会再派发此条', ['settled']),
  ] };
  // The genuinely independent unit edits a second dialogue, preserving the
  // original unknown unit and the owner's later Project changes.
  const laterDialogue = new DialogueService().create(editorProjectStore.getSnapshot()!.project, {
    shotId: IDS.shot, speakerType: 'narrator', text: '待续作', pointTimeMs: 800,
  });
  const withIndependentDialogue = new DialogueService().create(laterDialogue, {
    shotId: IDS.shot, speakerType: 'narrator', text: '独立待续作', pointTimeMs: 1400,
  });
  const takeAProject = editShotTake(withIndependentDialogue, IDS.shot, { kind: 'fork', name: 'A' }, randomUUID);
  await projects.save(root, takeAProject);
  const takeAId = takeAProject.shotTakes![0]!.activeId;
  editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
  const laterId = laterDialogue.shots[0]!.dialogues.find(line => line.id !== dialogueId)!.id;
  const independentId = withIndependentDialogue.shots[0]!.dialogues.find(line => line.id !== dialogueId && line.id !== laterId)!.id;
  script.units[2] = unit('dependent', { kind: 'dialogue-text', dialogueId: independentId }, '不能执行', ['lost']);
  script.units[3] = unit('changed', { kind: 'dialogue-text', dialogueId: laterId }, '旧候选不得覆盖人工修改', ['settled']);
  script.units.push(unit('changed-dependent', { kind: 'dialogue-text', dialogueId: independentId }, '不能依附冲突继续', ['changed']),
    unit('independent', { kind: 'dialogue-text', dialogueId: independentId }, '继续独立部分', ['settled']),
    unit('second-title', { kind: 'shot-title' }, '二校', ['settled']),
    unit('unrelated-title', { kind: 'shot-title' }, '没声明依赖不可用一校作基准'));

  let wire = await openWire();
  try {
    const payload = { operationId, session: wire.session(), expectedRevision: 0, durable: true, script };
    expect(await wire.run('production.submit', payload)).toMatchObject({ ok: true });
    await originalAckLost;
    // Sender disconnected after submission; the same live identity can still
    // query its detached work using a fresh socket.
    expect(await wire.run('production.status', { operationId, session: wire.session() }))
      .toMatchObject({ data: { status: 'running' } });
    wire.close();
    const current = (await projects.openReadOnly(root)).project;
    await projects.save(root, { ...current, name: '重启前人工修订', shots: current.shots.map(shot => ({ ...shot,
      dialogues: shot.dialogues.map(line => line.id === laterId ? { ...line, text: '断线后人工修改' } : line),
    })) });
    editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    withhold = false;
    wire = await openWire();
    const session = wire.session();
    const prior = { operationId, session };
    const savedA = (await projects.openReadOnly(root)).project;
    const savedB = editShotTake(savedA, IDS.shot, { kind: 'fork', name: 'B' }, randomUUID);
    await projects.save(root, savedB); // Same text, different actual native owner after reopening.
    editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    expect(await wire.run('production.reconcile', { operationId, session: wire.session() })).toMatchObject({ data: {
      eligible: ['second-title'], units: expect.arrayContaining([
        expect.objectContaining({ id: 'independent', state: 'unknown', conflict: 'target-changed' }),
      ]),
    } });
    const switchedBack = editShotTake(savedB, IDS.shot, { kind: 'switch', takeId: takeAId }, randomUUID);
    await projects.save(root, { ...switchedBack, shots: switchedBack.shots.map(shot => ({ ...shot, name: '手改镜头名' })) });
    editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    expect(await wire.run('production.reconcile', { operationId, session: wire.session() })).toMatchObject({ data: {
      eligible: [], units: expect.arrayContaining([
        expect.objectContaining({ id: 'second-title', state: 'unknown', conflict: 'target-changed' }),
      ]),
    } });
    await projects.save(root, switchedBack);
    editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    Object.assign(session, wire.session());
    expect(await wire.run('production.reconcile', prior)).toMatchObject({ data: {
      status: 'unknown', eligible: ['independent', 'second-title'], units: [
        { id: 'settled', state: 'verified' },
        { id: 'lost', state: 'unknown', original: { requestId: sent[1]!.requestId } },
        { id: 'dependent', state: 'pending', blockedBy: { kind: 'dependency', unitId: 'lost' } },
        { id: 'changed', state: 'unknown', conflict: 'target-changed' },
        { id: 'changed-dependent', state: 'pending', blockedBy: { kind: 'dependency', unitId: 'changed' } },
        { id: 'independent', state: 'pending' },
        { id: 'second-title', state: 'pending' },
        { id: 'unrelated-title', state: 'unknown', conflict: 'target-changed' },
      ],
    } });
    const unknownStatus = await wire.run('production.status', prior);
    const journalBeforeViews = await createProductionRecoveryStore(dir).read(operationId);
    expect(await wire.run('production.status', { ...prior, receiptMode: 'standard' })).toEqual(unknownStatus);
    expect(await wire.run('production.status', { ...prior, receiptMode: 'detailed' })).toMatchObject({ data: {
      ...unknownStatus.data, receiptMode: 'detailed', evidenceSummary: { unknownUnitCount: 3, eligibleUnitCount: 2 },
    } });
    for (const receiptMode of ['brief', 'diagnostic']) {
      expect(await wire.run('production.status', { ...prior, receiptMode })).toMatchObject({ data: {
        receiptMode, operationId, status: 'unknown', durable: true, eligible: ['independent', 'second-title'],
        units: unknownStatus.data.units, nextAction: { name: 'production.status', ...prior, receiptMode: 'standard' },
      } });
    }
    expect(await createProductionRecoveryStore(dir).read(operationId)).toEqual(journalBeforeViews);
    expect(sent).toHaveLength(2);
    await expect(wire.run('production.submit', { ...payload, ...prior, durable: undefined }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('INVALID_REQUEST') });
    await expect(wire.run('production.resume', { ...prior, expectedRevision: 99 }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });
    expect(await wire.run('production.resume', { ...prior, expectedRevision: 0 })).toMatchObject({ ok: true });
    await expect.poll(async () => (await wire.run('production.status', prior)).data.status).toBe('partial');
    expect(sent.map(item => item.goal)).toEqual(['settled', 'lost', 'independent', 'second-title']);
    const reopened = (await projects.openReadOnly(root)).project;
    wire.close();
    editorProjectStore.clear();
    editorProjectStore.open(root, reopened);
    wire = await openWire();
    Object.assign(session, wire.session());
    expect(await wire.run('production.reconcile', prior)).toMatchObject({ data: {
      units: expect.arrayContaining([
        expect.objectContaining({ id: 'settled', state: 'verified' }),
        expect.objectContaining({ id: 'second-title', state: 'verified' }),
      ]),
    } });
    expect(reopened.name).toBe('重启前人工修订');
    expect(reopened.shots[0]!.name).toBe('二校');
    expect(reopened.shots[0]!.dialogues).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: dialogueId, text: '未知回执已经写入' }),
      expect.objectContaining({ id: laterId, text: '断线后人工修改' }),
      expect.objectContaining({ id: independentId, text: '继续独立部分' }),
    ]));
    expect(await wire.run('production.cancel', prior)).toMatchObject({ data: { status: 'cancelled', eligible: [] } });
    wire.close();
    editorProjectStore.clear();
    editorProjectStore.open(root, reopened);
    wire = await openWire();
    const cancelled = { operationId, session: wire.session() };
    expect(await wire.run('production.reconcile', cancelled)).toMatchObject({ data: { status: 'cancelled', eligible: [] } });
    await expect(wire.run('production.resume', { ...cancelled, expectedRevision: 0 }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('UNAVAILABLE') });
    expect(sent).toHaveLength(4);
    editorProjectStore.open(second!.projectRoot, (await projects.openReadOnly(second!.projectRoot)).project);
    await expect(wire.run('production.reconcile', { operationId, session: wire.session() }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('NOT_FOUND') });
  } finally {
    wire.close();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

it('serializes an independent recovery observer with the same checkpoint publication', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-production-publication-'));
  try {
    const operationId = randomUUID();
    const writer = createProductionRecoveryStore(dir);
    const observer = createProductionRecoveryStore(path.join(dir, '.'));
    const journal = { version: 1 as const, operationId, signature: 'publication fixture',
      root: dir, projectId: randomUUID(), baseRevision: 0, status: 'active' as const,
      plan: { units: [{ id: 'one', script: '镜头：开场' }] },
      units: [{ id: 'one', state: 'settled' as const, proof: { kind: 'no-change' as const } }] };
    await writer.write(journal);
    const before = observer.read(operationId);
    const finish = writer.write({ ...journal, status: 'stopped' });
    const after = observer.read(operationId);
    const [prior, , published] = await Promise.all([before, finish, after]);
    expect(prior?.status).toBe('active');
    expect(published?.status).toBe('stopped');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('hands a reopened durable receipt to a fresh CLI watcher without resuming it', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-production-restart-watch-'));
  const projects = new ProjectService();
  let wire: Awaited<ReturnType<typeof openRecoveryWire>> | undefined;
  let cli: ChildProcessWithoutNullStreams | undefined;
  try {
    const doc = await projects.create(path.join(dir, 'production.pandastage'), { name: '断线续作' });
    editorProjectStore.open(doc.projectRoot, doc.project);
    const operationId = randomUUID();
    const store = createProductionRecoveryStore(dir);
    await store.write({ version: 1, operationId, signature: 'interrupted watcher fixture',
      root: await productionRoot(doc.projectRoot), projectId: doc.project.id, baseRevision: 0, status: 'stopped',
      plan: { units: [
        { id: 'finished', script: '镜头：已核对' },
        { id: 'opening', script: '镜头：开场' },
        { id: 'follow', dependsOn: ['opening'], script: '镜头：续镜' },
      ] },
      units: [
        { id: 'finished', state: 'settled', proof: { kind: 'no-change' }, step: { id: 'finished', status: 'succeeded' } },
        { id: 'opening', state: 'pending' }, { id: 'follow', state: 'pending' },
      ],
    });
    const before = await store.read(operationId);
    wire = await openRecoveryWire(dir, doc.project.id);
    const old = wire.session();
    wire.close();
    editorProjectStore.clear();
    editorProjectStore.open(doc.projectRoot, (await projects.openReadOnly(doc.projectRoot)).project);
    const project = editorProjectStore.getSnapshot()!.project;
    const dispatched: string[] = [];
    wire = await openRecoveryWire(dir, doc.project.id, {
      executeScript: command => {
        dispatched.push(String(command.script));
        return { ok: false, code: 'COMMAND_FAILED', message: 'Watching must not dispatch production.' };
      },
    });
    expect(wire.session()).not.toEqual(old);
    cli = spawn(process.execPath, [path.resolve('scripts/panda-live.cjs'), '--session-file', wire.descriptor, 'stream']);
    const lines = createInterface({ input: cli.stdout })[Symbol.asyncIterator]();
    const send = (id: string, command: object) => cli!.stdin.write(JSON.stringify({ id, command }) + '\n');
    const next = async () => {
      const row = await lines.next();
      if (row.done) throw Error('CLI closed before reporting the receipt.');
      return JSON.parse(row.value);
    };
    const watch = (session: typeof old) =>
      ({ name: 'watch', status: { name: 'production.status', session, operationId }, timeoutMs: 1000 });
    send('stale', watch(old));
    expect(await next()).toMatchObject({ id: 'stale', result: { ok: true } });
    expect(await next()).toMatchObject({ id: 'stale', event: 'receipt', state: 'unavailable',
      result: { ok: false, code: 'STALE_SESSION' } });

    send('takeover', watch(wire.session()));
    expect(await next()).toMatchObject({ id: 'takeover', result: { ok: true } });
    expect(await next()).toMatchObject({ id: 'takeover', event: 'receipt', state: 'interrupted', result: { ok: true,
      data: { operationId, status: 'interrupted', durable: true, eligible: ['opening', 'follow'], conditional: ['follow'],
        units: [{ id: 'finished', state: 'verified' }, { id: 'opening', state: 'pending' }, { id: 'follow', state: 'pending' }] },
    } });
    send('release', { name: 'unwatch', watchId: 'takeover' });
    expect(await next()).toMatchObject({ id: 'release', result: { ok: true, data: { released: false } } });
    expect(await store.read(operationId)).toEqual(before);
    expect(dispatched).toEqual([]);
    expect(editorProjectStore.getSnapshot()!.project).toBe(project);
  } finally {
    cli?.kill();
    wire?.close();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

it.each([false, true])('binds the original unsaved take and never falls back to disk (stale snapshot: %s)', async staleSnapshot => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-production-live-baseline-'));
  const projects = new ProjectService();
  let wire: Awaited<ReturnType<typeof openRecoveryWire>> | undefined;
  try {
    const doc = await projects.create(path.join(dir, 'live.pandastage'), { name: '演法' });
    const root = doc.projectRoot;
    const withDialogue = new DialogueService().create({ ...buildProject(), id: doc.project.id },
      { shotId: IDS.shot, speakerType: 'narrator', text: '同词不同演法', pointTimeMs: 250 });
    const savedA = editShotTake(withDialogue, IDS.shot, { kind: 'fork', name: 'A' }, randomUUID);
    const dialogueId = savedA.shots[0]!.dialogues[0]!.id;
    await projects.save(root, savedA);
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    let unblock!: () => void;
    const barrierReached = new Promise<void>(resolve => { unblock = resolve; });
    const goals: string[] = [];
    wire = await openRecoveryWire(dir, doc.project.id, {
      staleSnapshot: () => staleSnapshot,
      beforeApply(goal) {
        goals.push(goal);
        if (goal === 'barrier') { unblock(); return false; }
        return true;
      },
    });
    editorProjectStore.editProject(project => editShotTake(project, IDS.shot, { kind: 'fork', name: 'B' }, randomUUID), '换演法');
    const unsavedB = editorProjectStore.getSnapshot()!;
    expect(unsavedB.dirty).toBe(true);
    expect(unsavedB.project.shotTakes![0]!.activeId).not.toBe(savedA.shotTakes![0]!.activeId);
    const operationId = randomUUID();
    const dialogue = revisionUnit('line', { kind: 'dialogue-text', dialogueId }, '只改 B');
    const hold = revisionUnit('barrier', { kind: 'shot-title' }, '尚未执行');
    const dependent = revisionUnit('dependent', { kind: 'shot-title' }, '依赖对白', ['line']);
    const independent = revisionUnit('independent', { kind: 'shot-title' }, '独立的镜头改名');
    const units = staleSnapshot ? [dialogue, dependent, independent] : [hold, dialogue, dependent];
    await wire.run('production.submit', {
      operationId, session: wire.session(), expectedRevision: unsavedB.revision, durable: true, script: { units },
    });
    if (staleSnapshot) {
      // Every revision needs the exact original snapshot. No revision here
      // can take the earlier tracked A (even the unrelated title).
      await expect.poll(async () => (await wire!.run('production.status', { operationId, session: wire!.session() })).data.status).toBe('failed');
      expect(goals).toEqual([]);
      wire.close();
      editorProjectStore.clear();
      editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
      wire = await openRecoveryWire(dir, doc.project.id);
      const result = await wire.run('production.reconcile', { operationId, session: wire.session() });
      expect(result.data).toMatchObject({ eligible: [], units: expect.arrayContaining([
        { id: 'line', state: 'unknown', conflict: 'baseline-unavailable' },
      ]) });
      return;
    }
    await barrierReached;
    wire.close();
    editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    wire = await openRecoveryWire(dir, doc.project.id, {
      afterApply: async ({ goal }) => {
        goals.push(goal);
        await projects.save(root, editorProjectStore.getSnapshot()!.project);
        return true;
      },
    });
    const reconcile = () => wire!.run('production.reconcile', { operationId, session: wire!.session() });
    const resume = () => wire!.run('production.resume', { operationId, session: wire!.session(), expectedRevision: 0 });
    expect((await reconcile()).data).toMatchObject({ eligible: [], units: expect.arrayContaining([
      { id: 'line', state: 'unknown', conflict: 'target-changed' },
    ]) });
    await expect(resume()).rejects.toMatchObject({ stdout: expect.stringContaining('UNAVAILABLE') });
    expect(goals).toEqual(['barrier']);
    await projects.save(root, unsavedB.project);
    editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    expect((await reconcile()).data.eligible).toEqual(['line', 'dependent']);
    await resume();
    await expect.poll(async () => (await wire!.run('production.status', { operationId, session: wire!.session() })).data.status).toBe('partial');
    const reopened = (await projects.openReadOnly(root)).project;
    expect(reopened.shots[0]!.dialogues[0]!.text).toBe('只改 B');
    expect(reopened.shots[0]!.name).toBe('依赖对白');
    expect(goals).toEqual(['barrier', 'line', 'dependent']);
  } finally {
    wire?.close();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

it('continues a pending same-track revision after a verified different-frame edit, but preserves a later hand edit', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-production-motion-baseline-'));
  const projects = new ProjectService();
  let wire: Awaited<ReturnType<typeof openRecoveryWire>> | undefined;
  try {
    const doc = await projects.create(path.join(dir, 'motion.pandastage'), { name: '道具' });
    const root = doc.projectRoot;
    const original = { ...buildProject(), id: doc.project.id };
    original.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.depth = 0;
    await projects.save(root, original);
    const reopen = async () => {
      editorProjectStore.clear();
      editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    };
    await reopen();
    let unblock!: () => void;
    const barrierReached = new Promise<void>(resolve => { unblock = resolve; });
    const persist = async () => {
      await projects.save(root, editorProjectStore.getSnapshot()!.project);
      return true;
    };
    wire = await openRecoveryWire(dir, doc.project.id, {
      beforeApply(goal) {
        if (goal === 'barrier') { unblock(); return false; }
        return true;
      },
      afterApply: persist,
    });
    const operationId = randomUUID();
    const units = [revisionUnit('early', rootXAt(250), 55), revisionUnit('vertical', { ...rootXAt(250), property: 'transform.offsetY' }, 78, ['early']),
      revisionUnit('barrier', { kind: 'shot-title' }, '尚未执行'),
      revisionUnit('late', rootXAt(500), 80, ['vertical']), revisionUnit('unrelated', rootXAt(750), 95)];
    await wire.run('production.submit', { operationId, session: wire.session(), expectedRevision: 0, durable: true, script: { units } });
    await barrierReached;
    wire.close();
    const afterEarly = (await projects.openReadOnly(root)).project;
    await reopen();
    wire = await openRecoveryWire(dir, doc.project.id, { afterApply: persist });
    const reconcile = () => wire!.run('production.reconcile', { operationId, session: wire!.session() });
    expect((await reconcile()).data).toMatchObject({ eligible: ['late'], units: expect.arrayContaining([
      expect.objectContaining({ id: 'early', state: 'verified' }),
      expect.objectContaining({ id: 'vertical', state: 'verified' }),
      { id: 'unrelated', state: 'unknown', conflict: 'target-changed' },
    ]) });
    const shot = afterEarly.shots[0]!;
    const layer = shot.layers.find(row => row.id === IDS.layerAsset)!;
    const handEdited = { ...afterEarly, shots: afterEarly.shots.map(item => item.id !== shot.id ? item : { ...item, layers: item.layers.map(row =>
      row.id !== layer.id ? row : { ...row, x: row.x + 123 }) }) };
    await projects.save(root, handEdited);
    await reopen();
    expect((await reconcile()).data).toMatchObject({ eligible: [], units: expect.arrayContaining([
      { id: 'late', state: 'unknown', conflict: 'target-changed' },
    ]) });
    await expect(wire.run('production.resume', { operationId, session: wire.session(), expectedRevision: 0 }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('UNAVAILABLE') });
    expect((await projects.openReadOnly(root)).project).toEqual(handEdited);
    await projects.save(root, afterEarly);
    await reopen();
    await wire.run('production.resume', { operationId, session: wire.session(), expectedRevision: 0 });
    await expect.poll(async () => (await wire!.run('production.status', { operationId, session: wire!.session() })).data.status).toBe('partial');
    const final = (await projects.openReadOnly(root)).project.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!;
    expect(final.shotMotion?.tracks.find(track => track.property === 'transform.offsetY')?.keys)
      .toEqual(expect.arrayContaining([expect.objectContaining({ timeMs: 250, value: 78 })]));
    expect(final.shotMotion?.tracks.find(track => track.property === 'transform.offsetX')?.keys).toEqual(expect.arrayContaining([
      expect.objectContaining({ timeMs: 250, value: 55 }), expect.objectContaining({ timeMs: 500, value: 80 }),
    ]));
  } finally {
    wire?.close();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

it('does not seed a changed delivery copy or changed native alias, and keeps partial receipts partial', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-production-output-proof-'));
  const projects = new ProjectService();
  try {
    const doc = await projects.create(path.join(dir, 'copy.pandastage'), { name: '交付副本' });
    const saved = { ...buildProject(), id: doc.project.id };
    await projects.save(doc.projectRoot, saved);
    const proof = await productionCopyProof(doc.projectRoot, saved.id, randomUUID());
    const noDirector = async () => { throw Error('Unexpected Director lookup'); };
    expect(await verifyProductionRecoveryProof(proof, saved, noDirector)).toBe(true);
    await projects.save(doc.projectRoot, { ...saved, name: '改过但仍同一 UUID' });
    expect(await verifyProductionRecoveryProof(proof, saved, noDirector)).toBe(false);

    const layer = saved.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!;
    if (layer.source.kind !== 'asset') throw Error('Expected the fixture image source.');
    const step = { id: 'prop', status: 'succeeded' as const,
      slotAliases: { prop: { shotId: IDS.shot, layerId: IDS.layerAsset,
        binding: { kind: 'image' as const, assetId: layer.source.assetId } } } };
    expect(recoveryAliasesExist(step, saved)).toBe(true);
    expect(recoveryAliasesExist(step, { ...saved, shots: saved.shots.map(shot => ({ ...shot, layers: shot.layers.map(row =>
      row.id === layer.id ? { ...row, source: { kind: 'asset', assetId: randomUUID() } } : row) })) })).toBe(false);
    expect(productionRestartState('stopped', [{ state: 'verified', step }], 0)).toBe('completed');
    expect(productionRestartState('stopped', [{ state: 'verified', step: { ...step, status: 'partial' } }], 0)).toBe('partial');
    expect(productionRestartState('stopped', [{ state: 'verified', step: { ...step, status: 'partial' } },
      { state: 'pending' }], 0)).toBe('partial');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each([false, true])('rechecks an acknowledged no-change prerequisite against the reopened title (saved=%s)', async (saveTitle) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-production-no-change-'));
  const projects = new ProjectService();
  let wire: Awaited<ReturnType<typeof openRecoveryWire>> | undefined;
  try {
    const root = (await projects.create(path.join(dir, 'original.pandastage'), { name: '原件' })).projectRoot;
    const original = (await projects.openReadOnly(root)).project;
    const project = new DialogueService().create({ ...buildProject(), id: original.id }, {
      shotId: IDS.shot, speakerType: 'narrator', text: '原对白', pointTimeMs: 250,
    });
    const dialogueId = project.shots[0]!.dialogues[0]!.id;
    await projects.save(root, project);
    editorProjectStore.open(root, project);
    const desired = '已在编辑器改名';
    editorProjectStore.editProject(current => ({ ...current, shots: current.shots.map(shot => ({ ...shot, name: desired })) }));
    let interrupted!: () => void;
    const paused = new Promise<void>(resolve => { interrupted = resolve; });
    wire = await openRecoveryWire(dir, project.id, {
      beforeApply: goal => { if (goal === 'interruption') { interrupted(); return false; } return true; },
    });
    const operationId = randomUUID();
    const script = { units: [
      revisionUnit('nochange', { kind: 'shot-title' }, desired),
      revisionUnit('interruption', { kind: 'shot-title' }, '不可重发'),
      revisionUnit('dialogue', { kind: 'dialogue-text', dialogueId }, '只有前置已存才修改', ['nochange']),
      revisionUnit('independent', rootXAt(500), 70),
    ] };
    await wire.run('production.submit', { operationId, session: wire.session(), durable: true,
      expectedRevision: editorProjectStore.getSnapshot()!.revision, script });
    await paused;
    if (saveTitle) await projects.save(root, editorProjectStore.getSnapshot()!.project);
    wire.close();
    editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const dispatched: string[] = [];
    wire = await openRecoveryWire(dir, project.id, { beforeApply: goal => { dispatched.push(goal); return true; } });
    const parameters = { operationId, session: wire.session() };
    const reconciled = await wire.run('production.reconcile', parameters);
    expect(reconciled.data).toMatchObject({ eligible: saveTitle ? ['dialogue', 'independent'] : ['independent'],
      units: expect.arrayContaining([expect.objectContaining({ id: 'nochange', state: saveTitle ? 'verified' : 'unknown' })]) });
    await wire.run('production.resume', { ...parameters, expectedRevision: 0 });
    // Dispatch precedes the final recovery journal write. Wait for its receipt
    // before checking the full dispatch list and removing the directory.
    await expect.poll(async () => (await wire!.run('production.status', parameters)).data.status).toBe('partial');
    expect(dispatched).toEqual(saveTitle ? ['dialogue', 'independent'] : ['independent']);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues[0]!.text)
      .toBe(saveTitle ? '只有前置已存才修改' : '原对白');
  } finally {
    wire?.close();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

it.each([false, true])('resumes only the listed consumers of an exact verified partial product (independent=%s)', async independent => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-production-partial-slots-'));
  const projects = new ProjectService();
  let wire: Awaited<ReturnType<typeof openRecoveryWire>> | undefined;
  try {
    const doc = await projects.create(path.join(dir, 'production.pandastage'), { name: '续作' });
    const original = { ...buildProject(), id: doc.project.id };
    const slot = { kind: 'prop' as const, blockIndex: 1, index: 0 };
    const otherSlot = { ...slot, index: 1 };
    const script = '镜头：有产物的前置\n道具：原杯、缺件';
    const image = original.assets.find(asset => asset.kind === 'image')!;
    const binding = { kind: 'image' as const, assetId: image.id };
    const formal = planScriptPerformance(original, script, { overrides: { scene: { '1': { props: { '0': binding } } } } });
    const saved = captureGenesisScriptSource(formal);
    if (!saved) throw new Error('Native source generation produced no candidate.');
    const shotId = formal.createdShotIds[0]!;
    const layerId = saved.shots.find(shot => shot.id === shotId)!.layers.find(layer =>
      layer.source.kind === 'asset' && layer.source.assetId === image.id)!.id;
    await projects.save(doc.projectRoot, saved);
    editorProjectStore.open(doc.projectRoot, (await projects.openReadOnly(doc.projectRoot)).project);
    const operationId = randomUUID();
    const prior = { id: 'prior', script, slotAliases: { cup: slot, missing: otherSlot } };
    const consumer = (id: string, alias: string) => ({ id, dependsOn: ['prior'], script: `镜头：${id}\n道具：同一杯`,
      slotReferences: [{ target: slot, unitId: 'prior', alias }] });
    const separate = { id: 'independent', revise: DirectorUnitRevisionSchema.parse(revisionUnit('independent', rootXAt(500), 82).revise) };
    const recoveryPlan = [{ ...prior }, consumer('proven', 'cup'), consumer('missing-consumer', 'missing'),
      { id: 'plain', dependsOn: ['prior'], script: '镜头：不用已证产物' }, ...(independent ? [separate] : [])];
    const plan = ProductionScriptSchema.parse({ units: recoveryPlan });
    if (typeof plan === 'string') throw new Error('Expected an explicit recovered unit plan.');
    // The fixture starts at a previously durable native partial result.
    await createProductionRecoveryStore(dir).write({ version: 1, operationId, signature: 'native partial fixture',
      root: await productionRoot(doc.projectRoot), projectId: saved.id, baseRevision: 0, status: 'stopped',
      plan, units: [{
        id: 'prior', state: 'settled', proof: { kind: 'shots', ids: [shotId] },
        step: { id: 'prior', status: 'partial', shotIds: [shotId], slotAliases: { cup: { shotId, layerId, binding } } },
      }, ...recoveryPlan.slice(1).map(unit => ({ id: unit.id, state: 'pending' as const,
        ...(unit.id === 'independent' ? { takeOwner: null, baselineDigest: productionRevisionBaseline(saved, separate.revise) } : {}),
      }))],
    });
    const dispatched: unknown[] = [];
    const persist = async () => { await projects.save(doc.projectRoot, editorProjectStore.getSnapshot()!.project); };
    wire = await openRecoveryWire(dir, saved.id, {
      executeScript: command => {
        dispatched.push(command.script);
        const nextPlan = planScriptPerformance(editorProjectStore.getSnapshot()!.project, command.script as string,
          { overrides: { scene: command.scene } });
        const next = captureGenesisScriptSource(nextPlan);
        if (!next) return { ok: false, code: 'COMMAND_FAILED', message: 'Fixture native plan had no candidate.' };
        editorProjectStore.updateProject(next, '续作');
        return { ok: true, data: { revision: editorProjectStore.getSnapshot()!.revision,
          changed: true, createdShotIds: nextPlan.createdShotIds } };
      },
      afterScript: persist,
      beforeApply: goal => { dispatched.push(goal); return true; },
      afterApply: async () => { await persist(); return true; },
    });
    const identity = { operationId, session: wire.session() };
    expect((await wire.run('production.reconcile', identity)).data).toMatchObject({
      eligible: independent ? ['proven', 'independent'] : ['proven'],
    });
    await wire.run('production.resume', { ...identity, expectedRevision: 0 });
    await expect.poll(async () => (await wire!.run('production.status', identity)).data.status).toBe('partial');
    expect(dispatched).toEqual(independent ? ['镜头：proven\n道具：同一杯', 'independent'] : ['镜头：proven\n道具：同一杯']);
    expect((await projects.openReadOnly(doc.projectRoot)).project.shots.find(shot => shot.name === 'proven')?.layers)
      .toEqual(expect.arrayContaining([expect.objectContaining({ source: { kind: 'asset', assetId: image.id } })]));
  } finally {
    wire?.close();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

it.each(['success', 'partial', 'missing'] as const)('reconciles a pending producer and conditionally continues its actual matching consumers (%s)', async variant => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-production-pending-slots-'));
  const projects = new ProjectService();
  let wire: Awaited<ReturnType<typeof openRecoveryWire>> | undefined;
  try {
    const doc = await projects.create(path.join(dir, 'production.pandastage'), { name: '续作' });
    const fixture = buildProject();
    const original = { ...fixture, id: doc.project.id, assets: fixture.assets.map(asset => ({ ...asset, relativePath: `assets/${asset.relativePath}` })) };
    await projects.save(doc.projectRoot, original);
    await Promise.all(original.assets.map(asset => writeFile(path.join(doc.projectRoot, asset.relativePath), 'copy fixture')));
    editorProjectStore.open(doc.projectRoot, (await projects.openReadOnly(doc.projectRoot)).project);
    const image = original.assets.find(asset => asset.kind === 'image')!;
    const binding = { kind: 'image' as const, assetId: image.id };
    const prop = { kind: 'prop' as const, blockIndex: 1, index: 0 };
    const prior = { id: 'prior', script: '镜头：前置\n道具：原杯', slotAliases: { cup: prop } };
    const follow = { id: 'follow', dependsOn: ['prior'], script: '镜头：续镜\n道具：复用杯',
      slotReferences: [{ target: prop, unitId: 'prior', alias: 'cup' }] };
    const deliver = { id: 'deliver', dependsOn: ['follow'], saveCopy: { parentDirectory: dir, projectName: '交付' } };
    const independent = { id: 'independent', script: '镜头：独立' };
    const units = [prior, follow, deliver, independent];
    const operationId = randomUUID(), journal = createProductionRecoveryStore(dir);
    await journal.write({ version: 1, operationId, signature: 'pending fixture', root: await productionRoot(doc.projectRoot),
      projectId: original.id, baseRevision: 0, status: 'stopped', plan: { units },
      units: units.map(({ id }) => ({ id, state: 'pending' })),
    });
    const unused = () => { throw Error('No media/export preparation expected for a native copy.'); };
    const exportJobs = createDesktopExportJobs(
      { selectOutput: unused, prepare: unused, cancel: unused, discard: unused, peekSnapshotRetryStatus: unused },
      { getActiveJobId: () => null, getJob: () => null, cancelJob: unused, getCompletedOutputPath: unused },
      unused, root => root === doc.projectRoot ? { ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId() } : null,
      projects,
    );
    const dispatched: string[] = [];
    // The native copy and saves run asynchronously after resume. Start polling
    // for settlement only after the last expected script has actually saved.
    let markSaved!: () => void;
    const independentSaved = new Promise<void>(resolve => { markSaved = resolve; });
    wire = await openRecoveryWire(dir, original.id, {
      exportJobs,
      executeScript: command => {
        if (typeof command.script !== 'string') throw Error('Expected a fixture script.');
        dispatched.push(command.script);
        const producer = command.script === prior.script;
        const nextPlan = planScriptPerformance(editorProjectStore.getSnapshot()!.project, command.script, {
          overrides: { scene: producer && variant !== 'missing' ? { '1': { props: { '0': binding } } } : command.scene },
        });
        const next = captureGenesisScriptSource(nextPlan);
        if (!next) throw Error('Expected native saved scene.');
        editorProjectStore.updateProject(next, '续作');
        const shotId = nextPlan.createdShotIds[0]!;
        const layer = next.shots.find(shot => shot.id === shotId)?.layers.find(row =>
          row.source.kind === 'asset' && row.source.assetId === image.id);
        return { ok: true, data: { revision: editorProjectStore.getSnapshot()!.revision, changed: true, createdShotIds: [shotId],
          hasIssues: producer && variant !== 'success',
          ...(producer && variant !== 'missing' && layer ? { slotAliases: { cup: { shotId, layerId: layer.id, binding } } } : {}),
        } };
      },
      afterScript: async () => {
        const script = dispatched.at(-1);
        await projects.save(doc.projectRoot, editorProjectStore.getSnapshot()!.project);
        if (script === independent.script) markSaved();
      },
    });
    const identity = { operationId, session: wire.session() };
    expect((await wire.run('production.reconcile', identity)).data).toMatchObject({
      eligible: ['prior', 'follow', 'deliver', 'independent'], conditional: ['follow', 'deliver'],
    });
    await wire.run('production.resume', { ...identity, expectedRevision: 0 });
    await independentSaved;
    await expect.poll(async () => (await wire!.run('production.status', identity)).data.status)
      .toBe(variant === 'success' ? 'completed' : 'partial');
    expect(dispatched).toEqual(variant === 'missing' ? [prior.script, independent.script] : [prior.script, follow.script, independent.script]);
    const durable = (await journal.read(operationId))!;
    expect(durable.units.map(row => [row.id, row.state])).toEqual([
      ['prior', 'settled'], ['follow', variant === 'missing' ? 'pending' : 'settled'],
      ['deliver', variant === 'missing' ? 'pending' : 'settled'], ['independent', 'settled'],
    ]);
    if (variant === 'missing') {
      expect(await readdir(dir)).not.toContain('交付.pandastage');
      wire.close();
      editorProjectStore.clear();
      editorProjectStore.open(doc.projectRoot, (await projects.openReadOnly(doc.projectRoot)).project);
      wire = await openRecoveryWire(dir, original.id, { exportJobs });
      expect((await wire.run('production.reconcile', { operationId, session: wire.session() })).data).toMatchObject({
        eligible: [], units: [
          { id: 'prior', state: 'verified' },
          { id: 'follow', state: 'pending', blockedBy: { kind: 'missing-slot', unitId: 'prior', alias: 'cup' } },
          { id: 'deliver', state: 'pending', blockedBy: { kind: 'dependency', unitId: 'follow' } },
          { id: 'independent', state: 'verified' },
        ],
      });
      expect(dispatched).toEqual([prior.script, independent.script]);
    } else {
      const delivered = (await projects.openReadOnly(path.join(dir, '交付.pandastage'))).project;
      expect(delivered.shots.find(shot => shot.name === '续镜')?.layers)
        .toEqual(expect.arrayContaining([expect.objectContaining({ source: { kind: 'asset', assetId: image.id } })]));
    }
  } finally {
    wire?.close();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

it('revalidates the actual native same-value X receipt after a saved same-frame Y write without trusting changes to X', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-production-same-root-key-'));
  const projects = new ProjectService();
  let wire: Awaited<ReturnType<typeof openRecoveryWire>> | undefined;
  try {
    const doc = await projects.create(path.join(dir, 'project.pandastage'), { name: '同帧不同属性' });
    const keyX = (project: ReturnType<typeof buildProject>, value: number) => applyDesktopLayerKeyframe(project, {
      name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset,
      edit: { kind: 'upsert', timeMs: 250, values: { 'transform.offsetX': value } },
    }).project;
    const original = { ...buildProject(), id: doc.project.id };
    original.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.depth = 0;
    const authored = keyX(new DialogueService().create(original, {
      shotId: IDS.shot, speakerType: 'narrator', text: '原对白', pointTimeMs: 500,
    }), 55);
    const dialogueId = authored.shots[0]!.dialogues[0]!.id;
    await projects.save(doc.projectRoot, authored);
    const reopen = async () => {
      editorProjectStore.clear();
      editorProjectStore.open(doc.projectRoot, (await projects.openReadOnly(doc.projectRoot)).project);
    };
    await reopen();
    let pause!: () => void;
    const paused = new Promise<void>(resolve => { pause = resolve; });
    const observed: Array<{ id: string; revision: number }> = [];
    wire = await openRecoveryWire(dir, authored.id, {
      beforeApply: goal => { if (goal === 'interruption') { pause(); return false; } return true; },
      afterApply: async ({ goal }) => {
        observed.push({ id: goal, revision: editorProjectStore.getSnapshot()!.revision });
        await projects.save(doc.projectRoot, editorProjectStore.getSnapshot()!.project);
        return true;
      },
    });
    const operationId = randomUUID();
    const units = [revisionUnit('unchanged-x', rootXAt(250), 55),
      revisionUnit('saved-y', { ...rootXAt(250), property: 'transform.offsetY' }, 104, ['unchanged-x']),
      revisionUnit('interruption', { kind: 'shot-title' }, '未完成'),
      revisionUnit('line', { kind: 'dialogue-text', dialogueId }, '续作对白', ['unchanged-x'])];
    await wire.run('production.submit', { operationId, session: wire.session(), durable: true, expectedRevision: 0, script: { units } });
    await paused;
    expect(observed).toEqual([{ id: 'unchanged-x', revision: 0 }, { id: 'saved-y', revision: 1 }]);
    expect((await createProductionRecoveryStore(dir).read(operationId))?.units[0])
      .toMatchObject({ id: 'unchanged-x', state: 'settled', proof: { kind: 'director-root-no-change' } });
    const saved = (await projects.openReadOnly(doc.projectRoot)).project;
    wire.close();
    await reopen();
    wire = await openRecoveryWire(dir, authored.id, {
      afterApply: async () => { await projects.save(doc.projectRoot, editorProjectStore.getSnapshot()!.project); return true; },
    });
    const identity = () => ({ operationId, session: wire!.session() });
    expect((await wire.run('production.reconcile', identity())).data).toMatchObject({ eligible: ['line'], units: expect.arrayContaining([
      expect.objectContaining({ id: 'unchanged-x', state: 'verified' }), expect.objectContaining({ id: 'saved-y', state: 'verified' }),
    ]) });
    // Read an older pose-only receipt unchanged, but never release its
    // dependents: a coincidentally matching sampled frame proves no curve.
    const journal = createProductionRecoveryStore(dir);
    const currentProof = (await journal.read(operationId))!;
    const rootRevision = DirectorUnitRevisionSchema.parse(units[0]!.revise);
    const oldEvidence = createHash('sha256').update(JSON.stringify([observeDirectorUnitTarget(saved, rootRevision)])).digest('hex');
    await journal.write({ ...currentProof, units: currentProof.units.map(row => row.id === 'unchanged-x'
      ? { ...row, proof: { kind: 'director-no-change' as const, targetEvidence: oldEvidence } } : row) });
    expect((await wire.run('production.reconcile', identity())).data).toMatchObject({ eligible: [], units: expect.arrayContaining([
      expect.objectContaining({ id: 'unchanged-x', state: 'unknown' }), expect.objectContaining({ id: 'saved-y', state: 'verified' }),
    ]) });
    await expect(wire.run('production.resume', { ...identity(), expectedRevision: 0 }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('UNAVAILABLE') });
    await journal.write(currentProof);
    await projects.save(doc.projectRoot, keyX(saved, 123));
    await reopen();
    expect((await wire.run('production.reconcile', identity())).data).toMatchObject({ eligible: [], units: expect.arrayContaining([
      expect.objectContaining({ id: 'unchanged-x', state: 'unknown' }), expect.objectContaining({ id: 'saved-y', state: 'verified' }),
    ]) });
    await expect(wire.run('production.resume', { ...identity(), expectedRevision: 0 }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('UNAVAILABLE') });
    await projects.save(doc.projectRoot, saved);
    await reopen();
    await wire.run('production.resume', { ...identity(), expectedRevision: 0 });
    await expect.poll(async () => (await wire!.run('production.status', identity())).data.status).toBe('partial');
    const reopened = (await projects.openReadOnly(doc.projectRoot)).project.shots[0]!;
    expect(reopened.dialogues[0]!.text).toBe('续作对白');
    expect(reopened.layers.find(layer => layer.id === IDS.layerAsset)?.shotMotion?.tracks)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ property: 'transform.offsetX', keys: expect.arrayContaining([expect.objectContaining({ timeMs: 250, value: 55 })]) }),
        expect.objectContaining({ property: 'transform.offsetY', keys: expect.arrayContaining([expect.objectContaining({ timeMs: 250, value: 104 })]) }),
      ]));
  } finally {
    wire?.close();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

it('recovers the original saved director receipt if the final unit checkpoint was lost, without resending the edit', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-production-original-proof-'));
  const projects = new ProjectService();
  let wire: Awaited<ReturnType<typeof openRecoveryWire>> | undefined;
  try {
    const doc = await projects.create(path.join(dir, 'production.pandastage'), { name: '继续制作' });
    const root = doc.projectRoot;
    const original = new DialogueService().create({ ...buildProject(), id: doc.project.id }, {
      shotId: IDS.shot, speakerType: 'narrator', text: '原对白', pointTimeMs: 250,
    });
    const dialogueId = original.shots[0]!.dialogues[0]!.id;
    await projects.save(root, original);
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const operationId = randomUUID();
    const store = createProductionRecoveryStore(dir);
    const dispatched: string[] = [];
    let dispatchStopped!: () => void;
    const barrier = new Promise<void>(resolve => { dispatchStopped = resolve; });
    const open = () => openRecoveryWire(dir, original.id, {
      beforeApply: goal => {
        dispatched.push(goal);
        if (goal !== 'barrier') return true;
        dispatchStopped();
        return false;
      },
      afterApply: async () => {
        await projects.save(root, editorProjectStore.getSnapshot()!.project);
        return true;
      },
    });
    wire = await open();
    await wire.run('production.submit', {
      operationId, session: wire.session(), expectedRevision: 0, durable: true, script: { units: [
        revisionUnit('first', { kind: 'shot-title' }, '已确认的第一步'),
        revisionUnit('barrier', { kind: 'shot-title' }, '未收到回执的单元'),
        revisionUnit('dependent', { kind: 'dialogue-text', dialogueId }, '只接着做未派发的单元', ['first']),
      ] },
    });
    await barrier;
    wire.close();
    const saved = (await projects.openReadOnly(root)).project;
    const journal = (await store.read(operationId))!;
    const first = journal.units[0]!;
    expect(first.state).toBe('settled');
    // Simulate only the checkpoint window: keep the actual Main-authenticated
    // Director file and saved project, but lose the last stamp for this row.
    const interrupted = { ...first, state: 'in-flight' as const, step: undefined, proof: undefined };
    const checkpoint = { ...journal, units: [interrupted, ...journal.units.slice(1)] };
    await store.write(checkpoint);
    const reopenWith = async (project: typeof saved) => {
      await projects.save(root, project);
      editorProjectStore.clear();
      editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
      wire = await open();
      return { operationId, session: wire.session() };
    };
    let identity = await reopenWith({ ...saved, shots: saved.shots.map(shot => ({ ...shot, name: '后来手改的镜头名' })) });
    const blocked = { data: { eligible: [], units: expect.arrayContaining([
      expect.objectContaining({ id: 'first', state: 'unknown' }),
      expect.objectContaining({ id: 'dependent', state: 'pending', blockedBy: { kind: 'dependency', unitId: 'first' } }),
    ]) } };
    expect(await wire.run('production.reconcile', identity)).toMatchObject(blocked);
    wire.close();
    identity = await reopenWith(saved);
    // Neither the matching native result nor the real receipt's request ID
    // can substitute for an exact original dispatch capture.
    const dispatch = interrupted.directorDispatch!;
    await store.write({ ...checkpoint, units: [
      { ...interrupted, directorDispatch: { ...dispatch, beforeRevision: dispatch.beforeRevision + 1 } },
      ...checkpoint.units.slice(1),
    ] });
    expect(await wire.run('production.reconcile', identity)).toMatchObject(blocked);
    await store.write(checkpoint);
    expect(await wire.run('production.reconcile', identity)).toMatchObject({ data: {
      eligible: ['dependent'], units: expect.arrayContaining([
        expect.objectContaining({ id: 'first', state: 'verified', step: expect.objectContaining({ status: 'succeeded', directorReviewId: first.original?.requestId }) }),
        expect.objectContaining({ id: 'barrier', state: 'unknown' }),
      ]),
    } });
    expect(dispatched).toEqual(['first', 'barrier']);
    await wire.run('production.resume', { ...identity, expectedRevision: 0 });
    await expect.poll(async () => (await wire!.run('production.status', identity)).data.status).toBe('partial');
    expect(dispatched).toEqual(['first', 'barrier', 'dependent']);
    const final = (await projects.openReadOnly(root)).project.shots[0]!;
    expect(final.name).toBe('已确认的第一步');
    expect(final.dialogues.find(line => line.id === dialogueId)?.text).toBe('只接着做未派发的单元');
  } finally {
    wire?.close();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

it.each(['recovery', 'result-chunks', 'single-job'] as const)('reopens the exact native movie after the enclosing production settlement was lost without rerunning the export (%s)', async scenario => {
  const { readFile, realpath } = await import('node:fs/promises');
  const { vi } = await import('vitest');
  const { ExportPreparationService } = await import('../../src/main/services/ExportPreparationService');
  const { ExportService } = await import('../../src/main/services/ExportService');
  const { FileSystemService } = await import('../../src/main/services/FileSystemService');
  const { FFmpegAdapter } = await import('../../src/main/services/FFmpegAdapter');
  const { encodeRgbaPng } = await import('../../src/main/services/sprite-sheet-atlas');
  const durableFiles = await import('../../src/main/services/fla-commit-primitives');
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-production-export-loss-'));
  const projects = new ProjectService();
  let wire: Awaited<ReturnType<typeof openRecoveryWire>> | undefined;
  let preparation: InstanceType<typeof ExportPreparationService> | undefined;
  const originalWrite = durableFiles.writeDurableJsonFile;
  try {
    const doc = await projects.create(path.join(dir, 'native.pandastage'), { name: '原片' });
    const png = Uint8Array.from(encodeRgbaPng({ width: 16, height: 16, data: Uint8Array.from({ length: 1024 }, (_, i) => i % 4 === 3 ? 255 : 75) }));
    const fixture = buildProject();
    const original = { ...fixture, id: doc.project.id, characters: [], voiceProfiles: [],
      assets: [{ ...fixture.assets[0]!, relativePath: 'assets/bg.png', width: 16, height: 16,
        sha256: createHash('sha256').update(png).digest('hex') }],
      shots: [{ ...fixture.shots[0]!, durationMs: 500, layers: [fixture.shots[0]!.layers[0]!] }] };
    await writeFile(path.join(doc.projectRoot, 'assets', 'bg.png'), png);
    await projects.save(doc.projectRoot, original);
    editorProjectStore.open(doc.projectRoot, (await projects.openReadOnly(doc.projectRoot)).project);
    const tracked = (root: string) => root === doc.projectRoot
      ? { ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId() } : null;
    preparation = new ExportPreparationService({ getCurrentProjectSnapshot: tracked });
    const adapter = new FFmpegAdapter({ ffmpegPath: process.env.PANDA_STAGE_FFMPEG_PATH ??
      (process.platform === 'win32' ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg'),
      ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ??
      (process.platform === 'win32' ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe') });
    const exporter = new ExportService({
      loadProbe: async () => { throw Error('Expected formal renderer'); },
      loadFormal: async request => ({ jobId: request.jobId, acknowledged: true }),
      renderFrame: async request => ({ ...request, width: 16, height: 16, pngBytes: png }),
      cancelJob: () => false,
    }, new FileSystemService(path.join(dir, 'export-work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    }), adapter);
    const started = vi.spyOn(exporter, 'startFormalExport');
    const makeJobs = () => createDesktopExportJobs(preparation!, exporter, async (request, onMedia) => {
      const input = await preparation!.acquireCandidateForExport(request.snapshotId);
      const handle = exporter.startFormalExport(input, () => preparation!.assertOutputTargetUnchanged(request.snapshotId));
      void handle.completion.then(async result => { onMedia(result.probe); await preparation!.finalizeCandidateExport(request.snapshotId); });
      return { jobId: handle.jobId, status: 'running' };
    }, tracked, projects);
    const operationId = randomUUID(), outputPath = path.join(dir, 'film.mp4');
    const exportUnit = { id: 'movie', exportMedia: { outputPath, target: { format: 'mp4', scope: { kind: 'project' },
      output: { width: 16, height: 16, fps: 24, fit: 'fit', quality: 'standard', audio: false, transparent: false } } } };
    if (scenario === 'single-job') {
      const jobs = makeJobs();
      wire = await openRecoveryWire(dir, original.id, { exportJobs: jobs });
      const jobId = randomUUID(), cancelled = randomUUID();
      const command = { ...exportUnit.exportMedia, jobId, expectedRevision: 0, session: wire.session() };
      await wire.run('export.prepare', command);
      await wire.run('export.start', { jobId, session: wire.session() });
      // Drop the client before reading the final receipt. Completion is durable without polling.
      await jobs.whenExportSettled(jobId);
      // The first read can still carry a previous attempt's warning while the retry settles.
      const inspect = vi.spyOn(jobs, 'inspect').mockReturnValueOnce({ ok: true,
        data: { jobId, status: 'completed', checkpointFailed: true } });
      expect((await wire.run('job.status', { jobId })).data).not.toHaveProperty('checkpointFailed');
      inspect.mockRestore();
      for (const receiptMode of ['brief', 'diagnostic']) {
        const { data } = await wire.run('job.status', { jobId, receiptMode });
        expect(data).toMatchObject({ pathWithheld: true, status: 'completed', completedFrames: 12 });
        expect(data).not.toHaveProperty('outputPath');
      }
      // Fill the existing 32-entry cache with blocked preflights. The published result must
      // remain available without launching, or even admitting, another copy of that movie.
      for (let i = 0; i < 32; i++) {
        const other = randomUUID();
        jobs.request({ name: 'export.prepare', ...command, session: { ...command.session, instanceId: command.session.instanceId! }, jobId: other,
          target: { format: 'mp4', scope: { kind: 'project' } } }, doc.projectRoot);
        await jobs.whenPrepared(other);
      }
      expect(jobs.has(jobId)).toBe(false);
      expect(await wire.run('job.status', { jobId })).toMatchObject({ data: { recovered: true, status: 'completed' } });
      expect(await wire.run('export.prepare', command)).toMatchObject({ data: { recovered: true, status: 'completed' } });
      await wire.run('export.prepare', { ...command, jobId: cancelled, outputPath: path.join(dir, 'cancelled.mp4') });
      await jobs.whenPrepared(cancelled);
      expect(await wire.run('job.cancel', { jobId: cancelled })).toMatchObject({ data: { status: 'cancelled' } });
      wire.close();
      wire = await openRecoveryWire(dir, original.id, { exportJobs: makeJobs() });
      await expect(wire.run('project.save-as', { session: wire.session(), jobId, expectedRevision: 0,
        parentDirectory: dir, projectName: 'different' })).rejects.toThrow(/jobId/);
      expect(await wire.run('job.status', { jobId })).toMatchObject({ data: { jobId, recovered: true, status: 'completed',
        nativeJobId: expect.any(String), outputPath: expect.any(String), completedFrames: 12 } });
      expect((await wire.run('job.status', { jobId, receiptMode: 'brief' })).data).not.toHaveProperty('outputPath');
      expect(await adapter.probeVideo(outputPath)).toMatchObject({ frameCount: 12 });
      expect(await wire.run('job.cancel', { jobId })).toMatchObject({ data: { accepted: false, status: 'completed' } });
      expect(await wire.run('job.status', { jobId: cancelled })).toMatchObject({ data: { status: 'cancelled', recovered: true } });
      await expect(wire.run('export.prepare', { ...command, session: wire.session(), outputPath: path.join(dir, 'new.mp4') }))
        .rejects.toThrow(/different export/);
      await writeFile(outputPath, 'another file');
      expect(await wire.run('job.status', { jobId })).toMatchObject({ data: { jobId, status: 'unknown', recovered: true } });
      expect(started).toHaveBeenCalledOnce();
      return;
    }
    // Let the native proof be written, then fail just the enclosing final
    // settlement. Reopening must use the original job rather than rerunning it.
    let prevented = false;
    const drop = vi.spyOn(durableFiles, 'writeDurableJsonFile').mockImplementation(async (value, options) => {
      const journal = value as { operationId?: string; units?: Array<{ id: string; state: string; proof?: { kind: string } }> };
      if (journal.operationId === operationId && journal.units?.some(unit => unit.id === 'movie' &&
          unit.state === 'settled' && unit.proof?.kind === 'export')) {
        prevented = true;
        throw new Error('Lost enclosing production receipt');
      }
      return originalWrite(value, options);
    });
    wire = await openRecoveryWire(dir, original.id, { exportJobs: makeJobs() });
    const journal = createProductionRecoveryStore(dir);
    const identity = () => ({ operationId, session: wire!.session() });
    await wire.run('production.submit', { ...identity(), durable: true, expectedRevision: 0, script: { units: [exportUnit] } });
    await expect.poll(() => prevented, { timeout: 10000 }).toBe(true);
    const durable = (await journal.read(operationId))!;
    expect(durable.units[0]).toMatchObject({ state: 'in-flight', original: { jobId: expect.any(String) },
      exportDispatch: { revision: 0, sourceDigest: expect.any(String) },
      proof: { kind: 'export', nativeJobId: expect.any(String), file: expect.any(String), sourceDigest: expect.any(String) } });
    const originalProof = durable.units[0]?.proof;
    if (originalProof?.kind !== 'export') throw Error('Missing original export proof.');
    expect(await realpath(originalProof.file)).toBe(await realpath(outputPath));
    const bytes = await readFile(outputPath);
    expect(await adapter.probeVideo(outputPath)).toMatchObject({ width: 16, height: 16, frameCount: 12, hasAudio: false });
    drop.mockRestore();
    if (scenario === 'result-chunks') {
      const { jobId, nativeJobId } = originalProof;
      const reference = (await wire.run('job.status', { jobId })).data.resultRef;
      expect(reference).toEqual({ jobId, nativeJobId, expectedRevision: 0, totalBytes: bytes.length, mimeType: 'video/mp4' });
      const { totalBytes, mimeType, ...ref } = reference;
      const request = { ...ref, session: wire.session(), byteLimit: 137 };
      const first = (await wire.run('job.result.read', request)).data;
      expect(first).toMatchObject({ byteOffset: 0, byteCount: 137, totalBytes, mimeType, nextOffset: 137 });
      expect(first).not.toHaveProperty('outputPath');
      expect(Buffer.from(first.chunkBase64, 'base64')).toEqual(bytes.subarray(0, 137));
      // Each request uses a new connection; this explicitly starts another
      // authenticated client after the first segment has already arrived.
      const reconnected = await desktopAutomationSocket(wire.descriptor);
      const middle = (await reconnected('job.result.read', { ...request, byteOffset: 137 })).data;
      const chunks = [first, middle];
      while (chunks.at(-1)!.nextOffset !== null) {
        chunks.push((await reconnected('job.result.read', { ...request, byteOffset: chunks.at(-1)!.nextOffset })).data);
      }
      expect(Buffer.concat(chunks.map(chunk => Buffer.from(chunk.chunkBase64, 'base64')))).toEqual(bytes);
      expect(chunks.at(-1)).toMatchObject({ nextOffset: null, totalBytes });
      const rejected = async (params: object, code: string) => {
        await expect(reconnected('job.result.read', params)).rejects.toMatchObject({
          stdout: expect.stringContaining('"code":"' + code + '"'),
        });
      };
      await rejected({ ...request, byteOffset: totalBytes }, 'INVALID_REQUEST');
      await rejected({ ...request, byteLimit: 49_153 }, 'INVALID_REQUEST');
      await rejected({ ...request, nativeJobId: randomUUID() }, 'NOT_FOUND');
      await rejected({ ...request, jobId: randomUUID() }, 'NOT_FOUND');
      expect((await wire.run('help', { command: 'job.result.read' })).data).toMatchObject({
        name: 'job.result.read', category: 'read', examples: [{ parameters: { byteOffset: 0 } }],
      });
      await rejected({ ...request, outputPath: path.join(dir, 'other.mp4') }, 'INVALID_REQUEST');
      await rejected({ ...request, expectedRevision: 1 }, 'REVISION_CONFLICT');
      const diagnosticRef = (await wire.run('job.status', { jobId })).data.diagnosticRef;
      expect(diagnosticRef).toMatchObject({ kind: 'diagnostic', jobId, nativeJobId, expectedRevision: 0,
        mimeType: 'application/json', sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
      const { totalBytes: diagnosticSize, mimeType: diagnosticMime, ...diagnosticIdentity } = diagnosticRef;
      const diagnosticRequest = { ...diagnosticIdentity, session: wire.session(), byteLimit: 71 };
      const diagnosticChunks = [(await wire.run('job.result.read', diagnosticRequest)).data];
      while (diagnosticChunks.at(-1)!.nextOffset !== null) {
        diagnosticChunks.push((await reconnected('job.result.read', {
          ...diagnosticRequest, byteOffset: diagnosticChunks.at(-1)!.nextOffset,
        })).data);
      }
      const diagnosticBytes = Buffer.concat(diagnosticChunks.map(chunk => Buffer.from(chunk.chunkBase64, 'base64')));
      expect(diagnosticBytes.length).toBe(diagnosticSize);
      expect(diagnosticChunks[0]).toMatchObject({ mimeType: diagnosticMime, sha256: diagnosticRef.sha256 });
      expect(createHash('sha256').update(diagnosticBytes).digest('hex')).toBe(diagnosticRef.sha256);
      const diagnostic = JSON.parse(diagnosticBytes.toString('utf8'));
      expect(diagnostic).toMatchObject({ version: 1, jobId, nativeJobId, status: 'completed',
        completedFrames: 12, evidence: { mediaProbe: true, publishedVideo: true } });
      expect(diagnosticBytes.toString('utf8')).not.toContain(dir);
      expect((await wire.run('job.status', { jobId })).data.diagnosticRef).toEqual(diagnosticRef);
      await rejected({ ...diagnosticRequest, sha256: '0'.repeat(64) }, 'NOT_FOUND');
      await rejected({ ...diagnosticRequest, byteOffset: diagnosticSize }, 'INVALID_REQUEST');
      await rejected({ ...diagnosticRequest, kind: 'project-package' }, 'UNAVAILABLE');

      await writeFile(outputPath, Buffer.alloc(bytes.length, 17));
      await rejected(request, 'NOT_FOUND');
      // Simulate a different Project instance with the same project id and
      // original bytes. Neither a stale nor newly rebound instance is valid.
      editorProjectStore.clear();
      editorProjectStore.open(doc.projectRoot, (await projects.openReadOnly(doc.projectRoot)).project);
      await rejected(request, 'STALE_SESSION');
      await rejected({ ...request, session: wire.session() }, 'STALE_SESSION');
      await rejected(diagnosticRequest, 'STALE_SESSION');
      await rejected({ ...diagnosticRequest, session: wire.session() }, 'STALE_SESSION');
      expect(started).toHaveBeenCalledTimes(1);
      return;
    }
    wire.close(); editorProjectStore.clear();
    editorProjectStore.open(doc.projectRoot, (await projects.openReadOnly(doc.projectRoot)).project);
    wire = await openRecoveryWire(dir, original.id, { exportJobs: makeJobs() });
    const restarted = await wire.run('production.reconcile', identity());
    expect(restarted.data).toMatchObject({ status: 'completed', eligible: [],
      units: [{ id: 'movie', state: 'verified', exportEvidence: 'verified-file', output: { kind: 'export', jobId: durable.units[0]!.original!.jobId } }] });
    const storedBeforeViews = await createProductionRecoveryStore(dir).read(operationId);
    expect(await wire.run('production.status', identity())).toEqual(restarted);
    expect(await wire.run('production.status', { ...identity(), receiptMode: 'standard' })).toEqual(restarted);
    expect(await wire.run('production.status', { ...identity(), receiptMode: 'detailed' })).toMatchObject({ data: {
      ...restarted.data, receiptMode: 'detailed', evidenceSummary: { verifiedUnitCount: 1, unknownUnitCount: 0 },
    } });
    for (const receiptMode of ['brief', 'diagnostic']) {
      const compact = await wire.run('production.status', { ...identity(), receiptMode });
      expect(compact).toMatchObject({ data: { receiptMode, operationId, status: 'completed', durable: true,
        eligible: [], conditional: [], units: [{ id: 'movie', state: 'verified', exportEvidence: 'verified-file',
          original: { jobId: durable.units[0]!.original!.jobId }, output: { kind: 'export', jobId: durable.units[0]!.original!.jobId, pathWithheld: true } }],
        nextAction: { name: 'production.status', ...identity(), receiptMode: 'standard' },
      } });
      expect(JSON.stringify(compact)).not.toContain(dir);
      expect(compact.data.units[0].output).not.toHaveProperty('outputPath');
    }
    expect(await createProductionRecoveryStore(dir).read(operationId)).toEqual(storedBeforeViews);
    expect(await readFile(outputPath)).toEqual(bytes);
    expect(started).toHaveBeenCalledTimes(1);
    // Cancellation after the late proof is a terminal plan choice, not a
    // deletion or permission to repeat the native movie.
    expect((await wire.run('production.cancel', identity())).data).toMatchObject({ status: 'cancelled', eligible: [] });
    expect((await wire.run('production.reconcile', identity())).data).toMatchObject({ status: 'cancelled', eligible: [],
      units: [{ id: 'movie', state: 'verified', exportEvidence: 'verified-file' }] });
    const current = (await projects.openReadOnly(doc.projectRoot)).project;
    await projects.save(doc.projectRoot, { ...current, name: '人工修订' });
    wire.close(); editorProjectStore.clear();
    editorProjectStore.open(doc.projectRoot, (await projects.openReadOnly(doc.projectRoot)).project);
    wire = await openRecoveryWire(dir, original.id, { exportJobs: makeJobs() });
    expect((await wire.run('production.reconcile', identity())).data).toMatchObject({ status: 'cancelled', eligible: [],
      units: [{ id: 'movie', state: 'unknown', exportEvidence: 'historical-file' }] });
    expect(await readFile(outputPath)).toEqual(bytes);
    await writeFile(outputPath, 'replacement');
    expect((await wire.run('production.reconcile', identity())).data).toMatchObject({ status: 'cancelled', eligible: [],
      units: [{ id: 'movie', state: 'unknown', exportEvidence: 'file-unavailable' }] });
    expect(started).toHaveBeenCalledTimes(1);
  } finally {
    wire?.close();
    vi.restoreAllMocks();
    editorProjectStore.clear();
    await preparation?.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}, 35_000);

it('checks supplied local transcript against actual recording bytes without recognizing or writing dialogue', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-local-transcript-'));
  const projects = new ProjectService();
  const original = await projects.create(path.join(dir, '录音 校对.pandastage'), { name: '录音 校对' });
  const root = original.projectRoot;
  const recordingAssetId = randomUUID();
  // Real silent PCM bytes: the separately supplied text is deliberately not
  // treated as an assertion that speech was recognized in this recording.
  const wav = Buffer.alloc(44 + 16000 * 2 * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  const sha256 = createHash('sha256').update(wav).digest('hex');
  const recording = path.join(root, 'assets', '录音.wav');
  await writeFile(recording, wav);
  const base = buildProject();
  const project = { ...base, id: original.project.id, assets: [...base.assets, {
    id: recordingAssetId, name: '录音', kind: 'audio' as const, relativePath: 'assets/录音.wav',
    mimeType: 'audio/wav', durationMs: 2000, sha256, metadata: { status: 'ready' as const, warnings: [] },
  }] };
  const authored = planScriptPerformance(project, '镜头：新校对句\n时长：2s\n对白：\n旁白：继续');
  const mapped = captureGenesisScriptSource(authored)!;
  const mappedSource = mapped.genesisScriptSources!.at(-1)!;
  const mappedShot = mapped.shots.find(shot => shot.id === authored.createdShotIds[0])!;
  const mappedLine = mappedShot.dialogues[0]!;
  const mappedEpisodeStartMs = mapped.shots.slice(0, mapped.shots.indexOf(mappedShot)).reduce((sum, shot) => sum + shot.durationMs, 0);
  await projects.save(root, mapped);
  editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
  const { vi } = await import('vitest');
  const engine = new LocalDialogueRecognition(path.join(dir, 'missing-runtime'), 'must-not-run');
  const recognize = vi.spyOn(engine, 'recognize');
  const wire = await openRecoveryWire(dir, project.id, { localDialogueRecognition: engine });
  try {
    const before = editorProjectStore.getSnapshot()!;
    const request = { session: wire.session(), shotId: IDS.shot, expectedRevision: before.revision,
      recordingAssetId, recordingEpisodeStartMs: 0, lines: [{ ordinal: 1, text: '好' },
        { ordinal: 2, text: '好' }, { ordinal: 3, text: '另一句' }, { ordinal: 4, text: '遗漏' }] };
    const timing = { kind: 'local-asr-result', engine: 'sherpa-onnx', version: 'fixture', sourceSha256: sha256,
      sourceDurationMs: 2000, cues: [{ text: '好', startMs: 100, endMs: 250 }, { text: '另一句', startMs: 200, endMs: 400 }] };
    const read = await wire.run('dialogue.alignment.inspect', { ...request, timing });
    expect(read).toMatchObject({ ok: true, data: { recognized: false, recordingMediaEvidence: 'actual-file-digest',
      transcriptProvenance: { evidence: 'caller-supplied-not-verified', engine: 'sherpa-onnx', version: 'fixture' },
      rows: [{ status: 'repeated', candidateCount: 1 }, { status: 'repeated', candidateCount: 1 },
        { status: 'overlap' }, { status: 'missing' }] } });
    await expect(wire.run('dialogue.alignment.inspect', { ...request, timing: { ...timing, sourceDurationMs: 1999 } }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });
    const localWindow = { ...timing, kind: 'local-alignment-result', window: { startMs: 600, endMs: 1000 },
      cues: [{ text: '好', startMs: 25, endMs: 100 }, { text: '另一句', startMs: 80, endMs: 150 },
        { text: '遗漏', startMs: 390, endMs: 410 }] };
    const reviewedWindow = await wire.run('dialogue.alignment.inspect', { ...request, timing: localWindow });
    expect(reviewedWindow).toMatchObject({ data: { recognized: false, aligned: false,
      recordingMediaEvidence: 'actual-file-digest', alignmentEvidence: 'caller-supplied-not-verified',
      alignmentWindow: { startMs: 600, endMs: 1000 }, issues: [{ block: 3 }],
      rows: [{ status: 'repeated', candidates: [{ sourceStartMs: 625, sourceEndMs: 700 }] },
        { status: 'repeated' }, { status: 'overlap', candidates: [{ sourceStartMs: 680, sourceEndMs: 750 }] },
        { status: 'window-unresolved', candidates: [] }] } });
    await expect(wire.run('dialogue.alignment.inspect', { ...request, timing: { ...localWindow,
      window: { startMs: 1800, endMs: 2001 } } })).rejects.toBeTruthy();
    const mappedRequest = { ...request, shotId: mappedShot.id, scriptSourceId: mappedSource.id, recordingEpisodeStartMs: mappedEpisodeStartMs,
      lines: [{ ordinal: 1, dialogueId: mappedLine.id, text: mappedLine.text }], timing: { kind: 'srt', text: '1\n00:00:00,100 --> 00:00:00,300\n继续\n' } };
    expect(await wire.run('dialogue.alignment.inspect', mappedRequest)).toMatchObject({ ok: true, data: {
      recognized: false, recordingMediaEvidence: 'actual-file-digest', rows: [{ recordingReviewCandidate: {
        recordingSha256: sha256, changesProject: false, row: { dialogueId: mappedLine.id,
          heard: { text: '继续', sourceStartMs: 100, sourceEndMs: 300, speaker: { kind: 'unknown' } } },
      } }] } });
    expect(recognize).not.toHaveBeenCalled(); // SRT and supplied transcript bypass ASR.
    const recognized = { status: 'recognized' as const, engine: 'sherpa-onnx' as const, version: 'fixture',
      modelRelease: 'sherpa-onnx-zipformer-ctc-zh-int8-2025-07-03' as const, modelSha256: 'b'.repeat(64),
      text: '继续', tokenStarts: [{ token: '继', startMs: 200 }, { token: '续', startMs: 460 }],
      pauses: [[820, 1200]] as [number, number][] };
    const local = { ...mappedRequest, timing: { kind: 'local-asr' } };
    recognize.mockResolvedValueOnce(recognized);
    expect(await wire.run('dialogue.alignment.inspect', local)).toMatchObject({ data: {
      recognized: true, recordingMediaEvidence: 'actual-file-digest', rows: [{
        recordingReviewCandidate: { evidence: 'local-asr-needs-listening', changesProject: false, recordingSha256: sha256,
          row: { rowId: mappedLine.id, dialogueId: mappedLine.id, heard: { speaker: { kind: 'unknown' }, sourceStartMs: 200, sourceEndMs: 820 } },
        },
      }],
    } });
    recognize.mockResolvedValueOnce({ ...recognized, aligned: [{ text: '继续', startMs: 230, endMs: 770 }] });
    expect(await wire.run('dialogue.alignment.inspect', local)).toMatchObject({ data: {
      recognized: true, rows: [{ aligned: true, alignmentEvidence: 'sherpa-onnx-fa-zh-aishell3-timing-only',
        recordingReviewCandidate: { changesProject: false, row: { heard: {
          text: '继续', speaker: { kind: 'unknown' }, sourceStartMs: 230, sourceEndMs: 770,
        } } },
      }],
    } });
    recognize.mockResolvedValueOnce(recognized);
    expect(await wire.run('dialogue.alignment.inspect', { ...request, timing: local.timing,
      lines: [{ ordinal: 1, text: '继续' }, { ordinal: 2, text: '继续' }, { ordinal: 3, text: '遗漏' }] }))
      .toMatchObject({ data: { rows: [{ status: 'repeated' }, { status: 'repeated' }, { status: 'window-unresolved' }] } });
    wav[44] = 1;
    await writeFile(recording, wav);
    recognize.mockResolvedValueOnce(recognized);
    await expect(wire.run('dialogue.alignment.inspect', local)).rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });
    await expect(wire.run('dialogue.alignment.inspect', mappedRequest)).rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });
    await expect(wire.run('dialogue.alignment.inspect', { ...request, timing: localWindow }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });
    await expect(wire.run('dialogue.alignment.inspect', { ...request, timing }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });
    expect(await wire.run('dialogue.alignment.inspect', { ...request, timing: { kind: 'local-asr' } }))
      .toMatchObject({ data: { recognized: false, engineStatus: 'unavailable', fallback: 'manual', rows: [{ status: 'manual' },
        { status: 'manual' }, { status: 'manual' }, { status: 'manual' }] } });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally {
    wire.close(); editorProjectStore.clear(); await rm(dir, { recursive: true, force: true });
  }
});

it('claims one explicitly unstarted portable numeric unit into the native target journal and resumes without replay', async () => {
  const sender = await mkdtemp(path.join(tmpdir(), 'panda-claim-source-'));
  const recipient = await mkdtemp(path.join(tmpdir(), 'panda-claim-target-'));
  const projects = new ProjectService({ canRestorePortableDependency: () => true });
  let wire: Awaited<ReturnType<typeof openRecoveryWire>> | undefined;
  try {
    const origin = await projects.create(path.join(sender, 'Origin.pandastage'), { name: 'Origin' });
    const fixture = buildProject(), layer = fixture.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!;
    const project = ProjectSchema.parse({ ...fixture, id: origin.project.id,
      assets: fixture.assets.map(asset => ({ ...asset, relativePath: 'assets/' + asset.relativePath,
        sha256: createHash('sha256').update(asset.id).digest('hex') })),
      shots: [{ ...fixture.shots[0]!, layers: [layer], backgroundLayerId: null, dialogues: [], audioClips: [], timelineEvents: [] }] });
    for (const asset of project.assets) await writeFile(path.join(origin.projectRoot, asset.relativePath), asset.id);
    const saved = await projects.save(origin.projectRoot, project);
    const sourceOperationId = randomUUID();
    const revision = DirectorUnitRevisionSchema.parse({ ...revisionUnit('numeric', rootXAt(500), 82).revise,
      goal: 'private-source-goal-not-transferable', candidates: [{ id: 'first', value: 82 }, { id: 'alternate', value: 17 }],
      budget: { maxCandidates: 2, maxPlanningMs: 5000 } });
    const plan = ProductionScriptSchema.parse({ units: [
      { id: 'finished', script: '镜头：already finished' },
      { id: 'unknown', saveCopy: { parentDirectory: sender, projectName: 'Do not repeat' } },
      { id: 'dependent', dependsOn: ['unknown'], revise: revision },
      { id: 'numeric', revise: revision },
    ] });
    if (typeof plan === 'string' || !('units' in plan)) throw Error('Expected native unit plan');
    const sourceStore = createProductionRecoveryStore(sender), targetStore = createProductionRecoveryStore(recipient);
    const targetBaseline = productionRevisionBaseline(saved.project, revision)!;
    const unknownRequestId = randomUUID();
    const journal = { version: 1 as const, operationId: sourceOperationId, signature: 'private-source-signature',
      root: await productionRoot(saved.projectRoot), projectId: saved.project.id, baseRevision: 0, status: 'stopped' as const, plan,
      units: [{ id: 'finished', state: 'settled' as const, step: { id: 'finished', status: 'succeeded' as const }, proof: { kind: 'no-change' as const } },
        { id: 'unknown', state: 'unknown' as const, original: { jobId: unknownRequestId } },
        { id: 'dependent', state: 'pending' as const, baselineDigest: targetBaseline, takeOwner: null },
        { id: 'numeric', state: 'pending' as const, baselineDigest: targetBaseline, takeOwner: null }] };
    await sourceStore.write(journal);
    const progress = await capturePortableProductionProgress(sourceStore, sourceOperationId, saved.projectRoot, saved.project, 3,
      async () => { throw Error('Unexpected source review read'); });
    expect(progress.units.filter(unit => !!unit.continuation).map(unit => unit.id)).toEqual(['numeric']);
    expect(progress.units[3]?.continuation).toMatchObject({ kind: 'numeric-root-key', value: 82, assetId: IDS.assetBg });
    const copy = await projects.saveAsCopy({ projectRoot: saved.projectRoot, parentDirectory: sender, projectName: 'Sealed',
      project: saved.project, revision: 3, openInstanceId: 1 }, () => undefined);
    const seal = await sealPortableProject(copy.projectRoot, copy.project, saved.projectRoot, saved.project, 3, progress, true);
    expect(seal.bytes.toString()).not.toContain('private-source-goal-not-transferable');
    expect(seal.bytes.toString()).not.toContain('private-source-signature');
    expect(JSON.stringify(progress)).not.toContain('alternate');
    const packagePath = await publishPortableProjectSeal(copy.projectRoot, seal);
    const transferred = path.join(recipient, 'incoming.json');
    await writeFile(transferred, await readFile(packagePath));
    const received = await projects.receivePortableCopy({ packagePath: transferred, sha256: seal.sha256,
      parentDirectory: recipient, projectName: 'Received', allowMissing: true });
    const operationId = portableTargetOperationId(received.projectId, sourceOperationId, 'numeric');
    const claim = { projectRoot: received.projectRoot, projectId: received.projectId, sha256: seal.sha256,
      sourceOperationId, sourceUnitId: 'numeric', authorize: 'claim-unstarted-unit' as const };
    const before = (await projects.openReadOnly(received.projectRoot)).project;
    // Simulate a manually forged local receipt reusing either sealed/source
    // identity. Native receiver identity must remain independent.
    const forged = await projects.receivePortableCopy({ packagePath: transferred, sha256: seal.sha256,
      parentDirectory: recipient, projectName: 'ForgedIdentity', allowMissing: true });
    const forgedProject = (await projects.openReadOnly(forged.projectRoot)).project;
    const forgedReceipt = path.join(forged.projectRoot, 'portable-project-receipt.json');
    const localReceipt = JSON.parse(await readFile(forgedReceipt, 'utf8'));
    for (const projectId of [saved.project.id, copy.project.id]) {
      await writeFile(path.join(forged.projectRoot, 'project.json'), JSON.stringify({ ...forgedProject, id: projectId }));
      await writeFile(forgedReceipt, JSON.stringify({ ...localReceipt, recipientProjectId: projectId }));
      await expect(claimPortableProductionUnit(targetStore, projects, { ...claim, projectRoot: forged.projectRoot, projectId })).rejects.toThrow('distinct');
      expect(await targetStore.read(portableTargetOperationId(projectId, sourceOperationId, 'numeric'))).toBeNull();
    }
    await expect(claimPortableProductionUnit(targetStore, projects, claim)).rejects.toThrow('dependency');
    expect(await targetStore.read(operationId)).toBeNull();
    for (const sourceUnitId of ['finished', 'unknown', 'dependent']) {
      await expect(claimPortableProductionUnit(targetStore, projects, { ...claim, sourceUnitId })).rejects.toThrow('unstarted');
      expect(await targetStore.read(portableTargetOperationId(received.projectId, sourceOperationId, sourceUnitId))).toBeNull();
    }
    const selected = saved.project.assets.find(asset => asset.id === IDS.assetBg)!;
    const file = path.join(recipient, 'selected.payload');
    await writeFile(file, IDS.assetBg);
    await projects.restorePortableDependency({ ...claim, assetId: IDS.assetBg, assetFile: file });
    // The two unused project assets are still missing; they cannot block the
    // independent known numeric target in its exact one-layer Shot.
    expect((await projects.inspectReceivedPortableCopy(claim)).sourceProgress?.units[3]).toMatchObject({
      targetClaim: { operationId, status: 'target-claim-state-not-checked' }, blockedByManagedAssets: [],
    });
    // Deliberately edit the receiving Shot before claiming, then restore the
    // original saved snapshot so the independent operation can be authorized.
    await projects.save(received.projectRoot, ProjectSchema.parse({ ...before, shots: before.shots.map(shot => ({ ...shot, name: 'Local conflict' })) }));
    await expect(claimPortableProductionUnit(targetStore, projects, claim)).rejects.toThrow('scope changed');
    await projects.save(received.projectRoot, before);
    // Generated FLA image metadata and finalized Shots are not the ordinary
    // editable bitmap path even if their bytes and original IDs are retained.
    const generated = (projectValue: typeof before) => ProjectSchema.parse({ ...projectValue,
      assets: projectValue.assets.map(asset => asset.id === IDS.assetBg
        ? { ...asset, mimeType: 'image/svg+xml', flaGraphicFrame: { definitionId: randomUUID(), ordinal: 0 } } : asset) });
    expect(portableRootKeyScope(generated(saved.project), revision)).toBeUndefined();
    expect(portableRootKeyScope(editShotApproval(saved.project, IDS.shot, 'finalize'), revision)).toBeUndefined();
    await projects.save(received.projectRoot, generated(before));
    await expect(claimPortableProductionUnit(targetStore, projects, claim)).rejects.toThrow('scope changed');
    await projects.save(received.projectRoot, before);
    const finalized = await projects.save(received.projectRoot, editShotApproval(before, IDS.shot, 'finalize'));
    await expect(claimPortableProductionUnit(targetStore, projects, claim)).rejects.toThrow('scope changed');
    await projects.save(received.projectRoot, editShotApproval(finalized.project, IDS.shot, 'unlock'));
    editorProjectStore.open(received.projectRoot, (await projects.openReadOnly(received.projectRoot)).project);
    const applied: string[] = [];
    wire = await openRecoveryWire(recipient, received.projectId, {
      projects, afterApply: async ({ goal }) => {
        applied.push(goal);
        await projects.save(received.projectRoot, editorProjectStore.getSnapshot()!.project);
        return true;
      },
    });
    const requestClaim = () => wire!.run('project.handoff', { sessionId: wire!.session().sessionId, action: { kind: 'claim-unit', ...claim } });
    const claimed = await requestClaim();
    expect(claimed).toMatchObject({ ok: true, data: { operationId, status: 'claimed-unstarted', wroteProject: false,
      portableClaim: { sourceOperationId, sourceUnitId: 'numeric', packageSha256: seal.sha256 } } });
    expect(applied).toEqual([]);
    expect((await projects.openReadOnly(received.projectRoot)).project.shots).toEqual(before.shots);
    expect((await targetStore.read(operationId))?.units).toEqual([{ id: 'numeric', state: 'pending', baselineDigest: targetBaseline, takeOwner: null }]);
    expect(await requestClaim()).toMatchObject({ ok: true, data: { operationId, status: 'already-claimed' } });
    const identity = { operationId, session: wire.session() };
    const targetBytes = path.join(received.projectRoot, selected.relativePath);
    await writeFile(targetBytes, 'wrong');
    await expect(wire.run('production.resume', { ...identity, expectedRevision: 0 })).rejects.toMatchObject({ stdout: expect.stringContaining('UNAVAILABLE') });
    expect(applied).toEqual([]);
    expect((await targetStore.read(operationId))?.units[0]?.state).toBe('pending');
    await writeFile(targetBytes, IDS.assetBg);
    expect(await wire.run('production.resume', { ...identity, expectedRevision: 0 })).toMatchObject({ ok: true });
    await expect.poll(async () => (await wire!.run('production.status', identity)).data.status).toBe('completed');
    expect(applied).toEqual(['交接未开始的数值关键帧修订']);
    const result = (await projects.openReadOnly(received.projectRoot)).project;
    expect(result.shots[0]!.layers[0]!.shotMotion?.tracks[0]?.keys).toEqual(expect.arrayContaining([expect.objectContaining({ timeMs: 500, value: 82 })]));
    expect(await requestClaim()).toMatchObject({ ok: true, data: { operationId, status: 'already-claimed' } });
    await expect(wire.run('production.resume', { ...identity, expectedRevision: editorProjectStore.getSnapshot()!.revision })).rejects.toMatchObject({ stdout: expect.stringContaining('UNAVAILABLE') });
    expect(applied).toHaveLength(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(before.shots);
    expect(await readFile(path.join(saved.projectRoot, selected.relativePath), 'utf8')).toBe(IDS.assetBg);
    expect((await projects.openReadOnly(saved.projectRoot)).project).toEqual(saved.project);
    expect(await sourceStore.read(sourceOperationId)).toEqual(journal);
  } finally {
    wire?.close();
    editorProjectStore.clear();
    await rm(sender, { recursive: true, force: true });
    await rm(recipient, { recursive: true, force: true });
  }
});

it('continues a proved dependent native prop on a separate target through GUI claim and Agent resume; compares a late source without overwrite', async () => {
  const sender = await mkdtemp(path.join(tmpdir(), 'panda-dependent-origin-'));
  const recipient = await mkdtemp(path.join(tmpdir(), 'panda-dependent-target-'));
  const projects = new ProjectService({ canRestorePortableDependency: () => true });
  let wire: Awaited<ReturnType<typeof openRecoveryWire>> | undefined;
  try {
    const origin = await projects.create(path.join(sender, 'Origin.pandastage'), { name: 'Origin' });
    const fixture = buildProject(), layer = fixture.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!;
    const base = ProjectSchema.parse({ ...fixture, id: origin.project.id,
      assets: fixture.assets.map(asset => ({ ...asset, relativePath: 'assets/' + asset.relativePath,
        sha256: createHash('sha256').update(asset.id).digest('hex') })),
      shots: [{ ...fixture.shots[0]!, layers: [layer], backgroundLayerId: null, dialogues: [], audioClips: [], timelineEvents: [] }] });
    for (const asset of base.assets) await writeFile(path.join(origin.projectRoot, asset.relativePath), asset.id);
    const authored = applyDesktopLayerKeyframe(base, { name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset,
      edit: { kind: 'upsert', timeMs: 250, values: { 'transform.offsetX': 55 } } }).project;
    const saved = await projects.save(origin.projectRoot, authored);
    editorProjectStore.open(saved.projectRoot, saved.project);
    let pause!: () => void;
    const paused = new Promise<void>(resolve => { pause = resolve; });
    const sourceOperationId = randomUUID(), producer = revisionUnit('producer', rootXAt(250), 55);
    const successor = revisionUnit('successor', { ...rootXAt(500), property: 'transform.offsetY' }, 82, ['producer']);
    const pendingUnknown = revisionUnit('unknown', { kind: 'shot-title' }, '未完成');
    wire = await openRecoveryWire(sender, saved.project.id, {
      beforeApply: goal => { if (goal === 'unknown') { pause(); return false; } return true; },
    });
    await wire.run('production.submit', { operationId: sourceOperationId, session: wire.session(), durable: true, expectedRevision: 0,
      script: { units: [producer, pendingUnknown, successor] } });
    await paused;
    const sourceStore = createProductionRecoveryStore(sender);
    expect((await sourceStore.read(sourceOperationId))?.units[0]).toMatchObject({ state: 'settled', proof: { kind: 'director-root-no-change' } });
    wire.close(); wire = undefined; editorProjectStore.clear();
    const current = (await sourceStore.read(sourceOperationId))!;
    // Simulate restart settlement of the original in-flight unknown operation;
    // keep the actual native director producer receipt and untouched successor.
    await sourceStore.write({ ...current, status: 'stopped', units: current.units.map(row =>
      row.id === 'unknown' ? { ...row, state: 'unknown' } : row) });
    const progress = await capturePortableProductionProgress(sourceStore, sourceOperationId, saved.projectRoot, saved.project, 3, async () => { throw Error('Unexpected receipt read'); });
    expect(progress.units.filter(unit => unit.continuation).map(unit => unit.id)).toEqual(['successor']);
    expect(progress.units[2]?.continuation).toMatchObject({ kind: 'dependent-root-key', producer: { unitId: 'producer', value: 55,
      trackDigest: observeDirectorRootTrackEvidence(saved.project, DirectorUnitRevisionSchema.parse(producer.revise)) } });
    const copy = await projects.saveAsCopy({ projectRoot: saved.projectRoot, parentDirectory: sender, projectName: 'Sealed',
      project: saved.project, revision: 3, openInstanceId: 1 }, () => undefined);
    const seal = await sealPortableProject(copy.projectRoot, copy.project, saved.projectRoot, saved.project, 3, progress);
    const packagePath = await publishPortableProjectSeal(copy.projectRoot, seal);
    const received = await projects.receivePortableCopy({ packagePath, sha256: seal.sha256, parentDirectory: recipient, projectName: 'Received' });
    const claim = { kind: 'claim-unit' as const, projectRoot: received.projectRoot, projectId: received.projectId, sha256: seal.sha256,
      sourceOperationId, sourceUnitId: 'successor', authorize: 'claim-unstarted-unit' as const };
    const targetStore = createProductionRecoveryStore(recipient), targetOperationId = portableTargetOperationId(received.projectId, sourceOperationId, 'successor');
    const before = (await projects.openReadOnly(received.projectRoot)).project;
    editorProjectStore.open(received.projectRoot, before);
    const applied: string[] = [];
    wire = await openRecoveryWire(recipient, received.projectId, { projects, afterApply: async ({ goal }) => {
      applied.push(goal); await projects.save(received.projectRoot, editorProjectStore.getSnapshot()!.project); return true;
    } });
    expect(await wire.guiHandoff({ kind: 'handoff', action: claim })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(await wire.guiHandoff({ kind: 'handoff', authorize: 'local-copy', action: claim })).toMatchObject({ ok: true,
      data: { operationId: targetOperationId, status: 'claimed-unstarted', wroteProject: false } });
    expect(await wire.run('project.handoff', { sessionId: wire.session().sessionId, action: claim })).toMatchObject({ ok: true,
      data: { operationId: targetOperationId, status: 'already-claimed' } });
    expect(await wire.guiHandoff({ kind: 'handoff', action: { kind: 'inspect-received', projectRoot: received.projectRoot,
      projectId: received.projectId, sha256: seal.sha256 } })).toMatchObject({ ok: true, data: { sourceProgress: { units: expect.arrayContaining([
        expect.objectContaining({ id: 'successor', targetClaim: { operationId: targetOperationId, status: 'target-claimed', next: 'query-target-operation-only' } })
      ]) } } });
    expect((await targetStore.read(targetOperationId))?.units.map(row => row.id)).toEqual(['successor']);
    const identity = { operationId: targetOperationId, session: wire.session() };
    expect(await wire.run('production.resume', { ...identity, expectedRevision: 0 })).toMatchObject({ ok: true });
    await expect.poll(async () => (await wire!.run('production.status', identity)).data.status).toBe('completed');
    expect(applied).toEqual(['交接已核验依赖的关键帧修订']);
    const targetAfter = (await projects.openReadOnly(received.projectRoot)).project;
    expect(targetAfter.shots[0]!.layers[0]!.shotMotion?.tracks).toEqual(expect.arrayContaining([
      expect.objectContaining({ property: 'transform.offsetX', keys: expect.arrayContaining([expect.objectContaining({ value: 55 })]) }),
      expect.objectContaining({ property: 'transform.offsetY', keys: expect.arrayContaining([expect.objectContaining({ value: 82 })]) }),
    ]));
    // A late genuine original result is still an independent source receipt.
    // Resume the original owner explicitly; never repeat its unknown unit.
    wire.close(); editorProjectStore.clear(); editorProjectStore.open(saved.projectRoot, saved.project);
    const sourceApplied: string[] = [];
    wire = await openRecoveryWire(sender, saved.project.id, { projects, afterApply: async ({ goal }) => {
      sourceApplied.push(goal); await projects.save(saved.projectRoot, editorProjectStore.getSnapshot()!.project); return true;
    } });
    const sourceIdentity = { operationId: sourceOperationId, session: wire.session() };
    expect(await wire.run('production.resume', { ...sourceIdentity, expectedRevision: 0 })).toMatchObject({ ok: true });
    await expect.poll(async () => (await sourceStore.read(sourceOperationId))?.units[2]?.state).toBe('settled');
    await expect.poll(async () => (await sourceStore.read(sourceOperationId))?.status).toBe('stopped');
    expect(sourceApplied).toEqual(['successor']);
    const finalSource = (await projects.openReadOnly(saved.projectRoot)).project;
    wire.close(); editorProjectStore.clear();
    const late = await projects.save(saved.projectRoot, ProjectSchema.parse({ ...finalSource,
      shots: finalSource.shots.map(shot => ({ ...shot, name: 'late source manual edit' })) }));
    const lateProgress = await capturePortableProductionProgress(sourceStore, sourceOperationId, late.projectRoot, late.project, 4,
      reviewId => createDirectorReviewStore(sender).get(late.project.id, late.projectRoot, reviewId));
    expect(lateProgress.units[2]).toMatchObject({ id: 'successor', state: 'verified' });
    expect(lateProgress.units[1]).toMatchObject({ id: 'unknown', state: 'unknown' });
    const lateCopy = await projects.saveAsCopy({ projectRoot: late.projectRoot, parentDirectory: sender, projectName: 'Late',
      project: late.project, revision: 4, openInstanceId: 1 }, () => undefined);
    const lateSeal = await sealPortableProject(lateCopy.projectRoot, lateCopy.project, late.projectRoot, late.project, 4, lateProgress);
    const latePath = await publishPortableProjectSeal(lateCopy.projectRoot, lateSeal);
    editorProjectStore.open(received.projectRoot, targetAfter);
    wire = await openRecoveryWire(recipient, received.projectId, { projects });
    expect(await wire.guiHandoff({ kind: 'handoff', action: { kind: 'inspect-received',
      projectRoot: received.projectRoot, projectId: received.projectId, sha256: seal.sha256,
      latePackage: { packagePath: latePath, sha256: lateSeal.sha256 } } })).toMatchObject({ ok: true, data: { comparison: {
        applied: false, shots: [{ shotId: IDS.shot, status: 'conflict' }],
        sourceProgressComparison: { operationId: sourceOperationId, units: expect.arrayContaining([
          { id: 'successor', baseState: 'unstarted', lateState: 'verified' }, { id: 'unknown', baseState: 'unknown', lateState: 'unknown' }
        ]) } } } });
    expect((await projects.openReadOnly(received.projectRoot)).project).toEqual(targetAfter);
    expect((await projects.openReadOnly(saved.projectRoot)).project).toEqual(late.project);
  } finally {
    wire?.close(); editorProjectStore.clear();
    await rm(sender, { recursive: true, force: true }); await rm(recipient, { recursive: true, force: true });
  }
}, 15_000);
