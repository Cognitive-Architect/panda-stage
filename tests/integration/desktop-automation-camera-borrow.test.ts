import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { ProjectService } from '../../src/main/services/ProjectService';
import { ProjectResourceImportService } from '../../src/main/services/ProjectResourceImportService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { cameraBorrowFixture } from '../helpers/cameraBorrowFixture';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';

it('borrows only verified saved source data through the authenticated route and rejects a changed source before applying', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-camera-borrow-'));
  const root = path.join(dir, 'new.pandastage'), oldRoot = path.join(dir, 'old.pandastage');
  const projects = new ProjectService();
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 2 };
  const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const reply = executeDesktopAutomation(request, (_project, _shot, range, geometry) =>
      range === 'project' && geometry?.width === 1080 && geometry.height === 1920 && geometry.fit === 'cover');
    if (reply.ok && request.command.name === 'query') reply.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result: reply });
  } };
  let close: (() => void) | undefined;
  try {
    const { old, target, source, match } = cameraBorrowFixture();
    const targetId = (await projects.create(root, { name: target.name })).project.id;
    const oldId = (await projects.create(oldRoot, { name: old.name })).project.id;
    const video = { id: randomUUID(), kind: 'video' as const, name: '授权视频', relativePath: 'assets/approved.mp4',
      sha256: createHash('sha256').update('local test bytes').digest('hex'), mimeType: 'video/mp4', width: 640, height: 480,
      durationMs: 3000, videoTiming: { codec: 'h264' as const, timeBase: { numerator: 1, denominator: 24 }, startTick: 0, endTick: 72,
        presentationTicks: [0, 1], hasAudio: false } };
    await writeFile(path.join(root, video.relativePath), 'local test bytes');
    await projects.save(root, { ...target, id: targetId, assets: [...target.assets, video] });
    await projects.save(oldRoot, { ...old, id: oldId });
    const persisted = (await projects.open(root)).project;
    editorProjectStore.open(root, persisted);
    const importer = new ProjectResourceImportService({ projectService: projects, getCurrentProjectSnapshot: requested =>
      requested === root ? { ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId() } : null });
    const chosen = await importer.selectSourceProject({ projectRoot: root, project: persisted, baseRevision: 0,
      openInstanceId: editorProjectStore.getProjectInstanceId()! }, oldRoot);
    if (!chosen.ok || chosen.status !== 'selected') throw new Error('Cannot select fixture saved source');
    close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs', userData: dir, appVersion: 'test',
      getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
      readSavedCameraBorrowSource: (root, token, asset) => importer.readSavedCameraBorrowSource(root, token, asset) });
    const sessionFile = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const send = await desktopAutomationSocket(path.join(dir, sessionFile));
    const state = await send('query', { target: { kind: 'project' } });
    const sendBorrow = (action: object, expectedRevision = 0) =>
      send('editorial.camera-borrow', { session: state.data.session, expectedRevision, action });
    await expect(sendBorrow({ kind: 'source', sourceToken: randomUUID() })).rejects.toThrow('来源选择');
    expect(await sendBorrow({ kind: 'source', sourceToken: chosen.sourceToken })).toMatchObject({ data: { projectId: oldId } });
    const request = { source: { ...source, sourceToken: chosen.sourceToken }, target: match };
    const plan = async () => (await sendBorrow({ kind: 'plan', ...request, previewInEditor: true })).data;
    const before = await plan();
    expect(before).toMatchObject({ status: 'planned', previewed: true, aspectChanged: true });
    expect(editorProjectStore.getSnapshot()!.project).toEqual(persisted);
    const altered = (await projects.openReadOnly(oldRoot)).project;
    altered.shots[0]!.camera!.keys[0]!.zoom = 1.32;
    await projects.save(oldRoot, altered);
    await expect(sendBorrow({ kind: 'apply', ...request, expectedPlanDigest: before.planDigest })).rejects.toThrow('来源、目标或画幅已变更');
    const current = await plan();
    expect(current.referenceDigest).not.toBe(before.referenceDigest);
    for (const modified of [{ ...match, occurrenceId: randomUUID() },
      { ...match, markerId: undefined, manualTargetMs: 1500 }, { ...match, output: { width: 1080, height: 1080, fit: 'crop' } }]) {
      await expect(sendBorrow({ kind: 'apply', source: request.source, target: modified, expectedPlanDigest: current.planDigest }))
        .rejects.toThrow('来源、目标或画幅已变更');
    }
    expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
    const sourceFile = path.join(oldRoot, 'project.json');
    const bytes = await readFile(sourceFile);
    const external = { kind: 'manual-video', assetId: video.id, authorizedReference: true, startMs: 0, eventMs: 1500,
      cuts: [1000, 2000], endMs: 3000, labels: ['建立', '动作', '反应'],
      samples: [0, 1000, 2000].map(timeMs => ({ timeMs, u: .5, v: .5, zoom: 1, rotationDeg: 0 })) };
    expect(await sendBorrow({ kind: 'plan', source: external, target: match })).toMatchObject({ data: { status: 'planned' } });
    await writeFile(path.join(root, video.relativePath), 'changed test bytes');
    await expect(sendBorrow({ kind: 'plan', source: external, target: match })).rejects.toThrow('缺失或换版');
    const applied = await sendBorrow({ kind: 'apply', ...request, expectedPlanDigest: current.planDigest });
    expect(applied).toMatchObject({ data: { status: 'applied' } });
    const after = editorProjectStore.getSnapshot()!;
    const inspected = await sendBorrow({ kind: 'inspect', sequenceId: applied.data.sequenceId, preview: true }, after.revision);
    expect(inspected).toMatchObject({ data: { receipt: { referenceDigest: current.referenceDigest }, previewed: true } });
    expect(after.project.shots).toEqual(persisted.shots);
    expect(await readFile(sourceFile)).toEqual(bytes);
  } finally {
    close?.(); editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
