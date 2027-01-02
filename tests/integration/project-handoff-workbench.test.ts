// @vitest-environment happy-dom
import '../helpers/paper-geometry-vitest-setup';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { ShotService } from '../../src/domain/services/ShotService';
import { editArsenalNote } from '../../src/domain/services/ArsenalNotes';
import { captureShotInputs } from '../../src/domain/services/ShotFinalService';
import { ProjectHandoffDialog, type ProjectHandoffRecovery } from '../../src/renderer/shell/ProjectHandoffDialog';
import { ProjectService } from '../../src/main/services/ProjectService';
import { ExportPreparationService } from '../../src/main/services/ExportPreparationService';
import { createDesktopExportJobs } from '../../src/main/ipc/desktop-automation-export';
import { createProductionRecoveryStore, productionRoot } from '../../src/main/ipc/desktop-automation-production-recovery';
import { ProductionScriptSchema } from '../../src/shared/structured-script-input';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { DesktopAutomationRendererRequestSchema, DesktopAutomationResultSchema, type DesktopProjectHandoffWorkbenchRequest } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

it('uses actual Main portable job and receiver owners from the GUI, with exact three-range read and missing-only restore', async () => {
  const sourceParent = await realpath(await mkdtemp(path.join(tmpdir(), 'handoff-gui-source-')));
  const targetParent = await realpath(await mkdtemp(path.join(tmpdir(), 'handoff-gui-target-')));
  let editorOpen = true;
  const projects = new ProjectService({ canRestorePortableDependency: () => !editorOpen });
  const created = await projects.create(path.join(sourceParent, 'Origin.pandastage'), { name: 'Origin' });
  const media = [Buffer.from('1234567890123456789012345678901234567'), Buffer.from('independent')];
  const assets = media.map((bytes, i) => ({ id: randomUUID(), name: '真实素材 ' + i, kind: 'audio' as const, durationMs: 1000,
    relativePath: 'assets/source-' + i + '.wav', mimeType: 'audio/wav', sha256: hash(bytes) }));
  await mkdir(path.join(created.projectRoot, 'assets'), { recursive: true });
  for (const [i, asset] of assets.entries()) await writeFile(path.join(created.projectRoot, asset.relativePath), media[i]!);
  const blank = new ShotService().create(ProjectSchema.parse({ ...created.project, assets }), { name: '续镜', durationMs: 1000 });
  const withNote = editArsenalNote(blank, blank.shots[0]!.id, { kind: 'add', category: 'repair', text: '获准场记', timeMs: 0 }, 'director');
  const withPrivate = editArsenalNote(withNote.project, blank.shots[0]!.id, { kind: 'add', category: 'repair', text: '内部场记，不交接', timeMs: 0 }, 'director');
  // Retain synthetic persisted repair receipts, not a claim that the animation was replayed.
  // The exact after version matches the actual shot; the older shot had another name.
  const earlier = ProjectSchema.parse({ ...withPrivate.project, shots: withPrivate.project.shots.map(shot => ({ ...shot, name: '修前镜头' })) });
  const before = captureShotInputs(earlier, earlier.shots[0]!);
  const withHistory = ProjectSchema.parse({ ...withPrivate.project, arsenalNotes: withPrivate.project.arsenalNotes!.map(note => {
    const allowed = note.id === withNote.value;
    return { ...note, repairHistory: [{
      id: randomUUID(), source: 'agent', problem: allowed ? '获准历史问题' : '不交接历史问题',
      solution: allowed ? '获准历史修法' : '不交接历史修法', outcome: 'unverified',
      noteVersionAtAttempt: before, before, after: note.version,
      nativeRework: { kind: 'source-cue-retime', markId: randomUUID(), cueId: randomUUID(), layerId: randomUUID(),
        fromMs: 0, toMs: 42, deltaFrames: 1, fps: withPrivate.project.fps, pictureEvidence: 'locator-only' },
      judgment: { source: 'director', outcome: allowed ? 'director-confirmed' : 'not-improved',
        comment: allowed ? '获准复核理由' : '私人复核理由，不交接' },
    }] };
  }) });
  const saved = await projects.save(created.projectRoot, withHistory);
  const publicNotes = saved.project.arsenalNotes!.filter(note => note.id === withNote.value);
  const baseline = await readFile(path.join(saved.projectRoot, 'project.json'));
  const operationId = randomUUID();
  const plan = ProductionScriptSchema.parse({ units: [
    ...assets.map((asset, index) => ({ id: 'use' + index, script: '镜头：续作', audioByOrdinal: { '1': { audioAssetId: asset.id } } })),
    { id: 'independent', script: '镜头：独立' },
  ] });
  if (typeof plan === 'string' || !('units' in plan)) throw Error('Expected native unit plan');
  await createProductionRecoveryStore(sourceParent).write({ version: 1, operationId, signature: 'local-only', root: await productionRoot(saved.projectRoot),
    projectId: saved.project.id, baseRevision: 0, status: 'stopped', plan,
    units: ['use0', 'use1', 'independent'].map(id => ({ id, state: 'pending' })) });
  const snapshot = { project: saved.project, revision: 3, dirty: false, openInstanceId: 7 };
  const preparation = new ExportPreparationService({ getCurrentProjectSnapshot: () => snapshot });
  const jobs = createDesktopExportJobs(preparation, {
    getActiveJobId: () => null, getJob: () => null, cancelJob: () => false, getCompletedOutputPath: () => null,
  }, async () => { throw Error('A sealed copy must never start a rendered export'); }, () => snapshot, projects);
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 17 };
  const sender = { id: 8, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    if (request.command.name !== 'query') throw Error('Expected project query');
    setImmediate(() => ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame },
      { requestId: request.requestId, result: { ok: true, data: {
        session: { sessionId: request.sessionId, projectId: saved.project.id, instanceId: 7 }, revision: 3,
        project: { root: saved.projectRoot }, desktopAvailability: { hasProject: true, dirty: false,
          paused: false, busy: false, navigationBlocked: true, visualAvailable: true, lifecycleAvailable: true },
      } } }));
  }};
  const stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, getWindow: () =>
    ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
    userData: sourceParent, cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: 'handoff-test',
    seriesTemplates: { projects, snapshot: () => snapshot }, exportJobs: jobs });
  const handler = ipc.handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.DESKTOP_AUTOMATION_PROJECT_HANDOFF)![1];
  const transport = async (request: DesktopProjectHandoffWorkbenchRequest) => DesktopAutomationResultSchema.parse(await handler({ sender, senderFrame }, request));
  const handoff = vi.fn(transport);
  const rehearsal = ipc.handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL)![1];
  const prior = Object.getOwnPropertyDescriptor(window, 'pandaStage');
  Object.defineProperty(window, 'pandaStage', { configurable: true, value: { desktopAutomation: {
    projectHandoff: handoff, rehearsal: (command: unknown) => rehearsal({ sender, senderFrame }, command),
  } } });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)!;
  const field = (label: string) => {
    const input = [...host.querySelectorAll('label')].find(l => l.textContent?.includes(label))?.querySelector('input');
    if (!input) throw Error('Missing input: ' + label);
    return input;
  };
  const type = async (label: string, value: string) => {
    const input = field(label); expect(input).toBeTruthy();
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); });
  };
  const tick = async (label: string) => { await act(async () => { field(label).click(); }); };
  const click = async (label: string) => { expect(button(label)).toBeTruthy(); await act(async () => { button(label).click(); }); };
  const wait = async (text: string) => {
    await act(async () => { for (let i = 0; i < 100 && !host.textContent?.includes(text); i++) await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(host.textContent).toContain(text);
  };
  const recovery: ProjectHandoffRecovery = {};
  const close = () => root.render(null);
  const open = () => root.render(createElement(ProjectHandoffDialog, { recovery, source: {
    name: 'Origin', projectId: saved.project.id, instanceId: 7, revision: 3, dirty: false, notes: saved.project.arsenalNotes ?? [], shots: saved.project.shots,
  }, onClose: close }));
  try {
    await act(async () => open());
    expect(button('封存独立副本').disabled).toBe(true);
    await type('独立工程存放目录', sourceParent);
    await type('新工程名称', 'Sealed');
    await tick('分离素材清单');
    await type('生产操作 ID', operationId);
    expect(host.textContent).toContain('获准场记');
    expect(host.textContent).toContain('内部场记，不交接');
    expect(host.textContent).toContain('获准历史问题');
    expect(host.textContent).toContain('获准历史修法');
    expect(host.textContent).toContain('未验证 · Agent');
    expect(host.textContent).toContain('后续判断：导演确认改善 · 导演 · 获准复核理由');
    expect(host.textContent).toContain('后续判断：没有改善 · 导演 · 私人复核理由，不交接');
    expect(field('获准场记').checked).toBe(false);
    expect(field('内部场记，不交接').checked).toBe(false);
    await tick('我确认有权');
    await tick('获准场记');
    expect(button('封存独立副本').disabled).toBe(true);
    await tick('我确认有权');
    expect(button('封存独立副本').disabled).toBe(false);
    await click('封存独立副本');
    await wait('原作业');
    const command = (handoff.mock.calls.find(([request]) => request.kind === 'seal')![0] as Extract<DesktopProjectHandoffWorkbenchRequest, { kind: 'seal' }>).command;
    expect(command.handoffNoteIds).toEqual([withNote.value]);
    await jobs.whenCopySettled(command.jobId);
    handoff.mockRejectedValueOnce(Error('暂时无法读取原作业'));
    await click('查询原封存作业');
    await wait('暂时无法读取原作业');
    await click('记录上方原作业号后关闭（结果未知，不重复封存）');
    expect(host.textContent).toBe('');
    await act(async () => open());
    expect(host.textContent).toContain(command.jobId);
    expect(button('封存独立副本').disabled).toBe(true);
    await click('查询原封存作业');
    await wait('已封存独立副本');
    expect(handoff.mock.calls.filter(([request]) => request.kind === 'seal')).toHaveLength(1);
    const packagePath = path.join(sourceParent, 'Sealed.pandastage', 'portable-project-seal.json');
    const packageBytes = await readFile(packagePath);
    const digest = hash(packageBytes);
    const sealedProject = await projects.openReadOnly(path.dirname(packagePath));
    const packedProject = Buffer.from(JSON.parse(packageBytes.toString('utf8')).entries[0].bytesBase64, 'base64').toString('utf8');
    expect(sealedProject.project.arsenalNotes).toEqual(publicNotes);
    expect(packedProject).toContain('获准场记');
    expect(JSON.parse(packedProject).arsenalNotes).toEqual(publicNotes);
    expect(packedProject).not.toContain('内部场记，不交接');
    expect(packedProject).not.toContain('不交接历史问题');
    expect(packedProject).not.toContain('不交接历史修法');
    expect(packedProject).not.toContain('私人复核理由，不交接');
    expect(await transport({ kind: 'seal-status', command: { ...command, projectName: 'Different' } })).toMatchObject({ ok: false });
    expect(await readdir(sourceParent)).not.toContain('Different.pandastage');
    await click('接收 / 补件');
    await click('核验封存及清单');
    await wait('缺件 0');
    expect(host.textContent).not.toContain('明确允许缺件接收');
    expect(host.textContent).toContain('原生产进度（只读证据，不是续作授权）');
    expect(host.textContent).toContain('封存场记 1 条 · 原样保留 1');
    expect(host.textContent).toContain('此工程包不包含选集');
    expect(host.textContent).toContain('跨作经验须单独取得本地授权');
    expect(host.textContent).not.toContain('内部场记');
    expect(button('接收独立工程').disabled).toBe(true);
    const chooser = host.querySelector<HTMLSelectElement>('select')!;
    await act(async () => { chooser.value = assets[0]!.id; chooser.dispatchEvent(new Event('change', { bubbles: true })); });
    await type('最大字节数', '13'); await click('读取并核验'); await wait('实际读取 [0, 13)');
    await click('读取下一段'); await wait('实际读取 [13, 26)');
    await click('读取下一段'); await wait('实际读取 [26, 37)');
    // The actual Main bridge returns three bounded, original-byte reads, never a fabricated digest.
    const action = { kind: 'read-asset' as const, packagePath, sha256: digest, assetId: assets[0]!.id };
    const chunks: Buffer[] = [];
    for (const byteOffset of [0, 13, 26]) {
      const result = await transport({ kind: 'handoff', action: { ...action, byteOffset, byteLimit: 13 } });
      expect(result).toMatchObject({ ok: true, data: { originProjectId: saved.project.id,
        sha256: assets[0]!.sha256, byteOffset, totalBytes: 37, byteCount: Math.min(13, 37 - byteOffset) } });
      if (!result.ok) throw Error(result.message);
      chunks.push(Buffer.from(String(result.data.chunkBase64), 'base64'));
    }
    expect(Buffer.concat(chunks)).toEqual(media[0]);
    // The complete local seal is ready for strict receipt. Only the transferred
    // manifest without its sibling media should require missing-file consent.
    await type('独立工程存放目录', targetParent); await type('新工程名称', 'Strict');
    await tick('我确认获准接收');
    expect(button('接收独立工程').disabled).toBe(false);
    const manifestOnly = path.join(targetParent, 'incoming.json');
    await writeFile(manifestOnly, packageBytes);
    await type('封存文件路径', manifestOnly);
    await click('核验封存及清单'); await wait('缺件 2');
    await type('独立工程存放目录', targetParent); await type('新工程名称', 'Received');
    await tick('我确认获准接收'); expect(button('接收独立工程').disabled).toBe(true);
    await tick('明确允许缺件接收'); await tick('我确认获准接收');
    expect(button('接收独立工程').disabled).toBe(false);
    // Receive itself succeeds natively, but the following read-only query fails once.
    handoff.mockImplementationOnce(transport).mockRejectedValueOnce(Error('暂时无法读取接收回执'));
    await click('接收独立工程'); await wait('暂时无法读取接收回执');
    expect(button('接收独立工程').disabled).toBe(true);
    await click('关闭'); expect(host.textContent).toBe('');
    await act(async () => open());
    expect(host.textContent).toContain('接收结果尚未核实');
    expect(field('接收工程目录').value).toContain('Received.pandastage');
    await click('核验原接收回执'); await wait('已核验原接收回执，未重复接收');
    expect(recovery.receivePending).toBeUndefined();
    expect(handoff.mock.calls.filter(([request]) => request.kind === 'handoff' && request.action.kind === 'receive')).toHaveLength(1);
    const receivedRoot = path.join(targetParent, 'Received.pandastage');
    const received = await projects.openReadOnly(receivedRoot);
    expect(received.project.id).not.toBe(saved.project.id);
    expect(received.project.arsenalNotes).toEqual(publicNotes);
    expect(host.textContent).toContain('缺失（仅此依赖待补证）');
    expect(host.textContent).toContain('本地明确受阻素材：' + assets[0]!.id);
    expect(host.textContent).toContain('现有场记输入匹配 1');
    expect(host.textContent).toContain('第二台实体机恢复未核验');
    expect(await transport({ kind: 'handoff', action: { kind: 'restore-dependency', projectRoot: receivedRoot,
      projectId: received.project.id, sha256: digest, assetId: assets[0]!.id,
      assetFile: path.join(saved.projectRoot, assets[0]!.relativePath) } })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    editorOpen = false;
    const restore = [...host.querySelectorAll('button')].find(b => b.textContent === '选定补件')!;
    await act(async () => restore.click());
    await type('获准补件文件路径', path.join(saved.projectRoot, assets[0]!.relativePath)); await tick('确认仅补此缺件');
    await click('核验并补齐'); await wait('已核验并补齐');
    expect(await readFile(path.join(receivedRoot, assets[0]!.relativePath))).toEqual(media[0]);
    expect(host.textContent).toContain('已核验');
    expect(host.textContent).toContain('缺失（仅此依赖待补证）');
    expect(host.textContent).not.toContain('本地明确受阻素材：' + assets[0]!.id);
    expect(host.textContent).toContain('本地明确受阻素材：' + assets[1]!.id);
    expect(await readFile(path.join(saved.projectRoot, 'project.json'))).toEqual(baseline);
    // Inexact source bytes and forged sender do not get a new target.
    const wrong = path.join(targetParent, 'changed.wav'); await writeFile(wrong, 'not the original');
    const supplement = { kind: 'restore-dependency' as const, projectRoot: receivedRoot, projectId: received.project.id,
      sha256: digest, assetId: assets[1]!.id, assetFile: wrong };
    expect(await transport({ kind: 'handoff', authorize: 'local-copy', action: supplement })).toMatchObject({ ok: false });
    expect(await handler({ sender, senderFrame: { routingId: -1 } }, { kind: 'handoff', authorize: 'local-copy', action: supplement }))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    if (process.platform !== 'win32') {
      const link = path.join(targetParent, 'redirect.wav'); await symlink(path.join(saved.projectRoot, assets[1]!.relativePath), link);
      expect(await transport({ kind: 'handoff', authorize: 'local-copy', action: { ...supplement, assetFile: link } })).toMatchObject({ ok: false });
    }
    expect(await readdir(path.join(receivedRoot, 'assets'))).toEqual(['source-0.wav']);
    // A lost receive-write reply has no verified receiver identity; keep it explicitly
    // unresolved even if a user inspects another valid receiver from this source.
    await click('核验封存及清单'); await wait('缺件 2');
    await type('独立工程存放目录', targetParent); await type('新工程名称', 'UnknownResult');
    await tick('明确允许缺件接收'); await tick('我确认获准接收');
    handoff.mockImplementationOnce(async request => {
      const result = await transport(request);
      expect(result.ok).toBe(true);
      throw Error('接收回复丢失');
    });
    await click('接收独立工程'); await wait('接收回复丢失');
    expect(recovery.receivePending?.target).toBeUndefined();
    await click('关闭'); await act(async () => open()); await wait('没有可信目标 ID');
    await type('接收工程目录', receivedRoot); await type('接收工程 ID', received.project.id);
    await click('核验原接收回执'); await wait('接收 ID');
    expect(recovery.receivePending?.command.projectName).toBe('UnknownResult');
    expect(host.textContent).toContain('没有可信目标 ID');
    const pending = recovery.receivePending!;
    const lookup = { kind: 'receive-status' as const, command: pending.command, receiveId: pending.receiveId };
    // Neither a different request for the same target nor a different target
    // from this package is the write whose acknowledgement went missing.
    expect(await transport({ ...lookup, receiveId: randomUUID() })).toMatchObject({ ok: false });
    expect(await transport({ ...lookup, command: { ...lookup.command, projectName: 'Received' } })).toMatchObject({ ok: false });
    handoff.mockRejectedValueOnce(Error('原接收仍无法核验'));
    await click('查回原接收结果'); await wait('原接收仍无法核验');
    expect(recovery.receivePending).toBe(pending);
    await click('查回原接收结果'); await wait('已核验原接收回执，未重复接收');
    const original = await projects.openReadOnly(path.join(targetParent, 'UnknownResult.pandastage'));
    expect(field('接收工程目录').value).toBe(original.projectRoot);
    expect(field('接收工程 ID').value).toBe(original.project.id);
    expect(recovery.receivePending).toBeUndefined();
    expect(host.textContent).toContain('缺失（仅此依赖待补证）');
    expect(handoff.mock.calls.filter(([request]) => request.kind === 'handoff' && request.action.kind === 'receive')).toHaveLength(2);

  } finally {
    await act(async () => root.unmount()); host.remove(); stop(); preparation.dispose();
    if (prior) Object.defineProperty(window, 'pandaStage', prior); else Reflect.deleteProperty(window, 'pandaStage');
    await rm(sourceParent, { recursive: true, force: true }); await rm(targetParent, { recursive: true, force: true });
  }
}, 45000);
