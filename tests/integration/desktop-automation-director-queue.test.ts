// @vitest-environment happy-dom
import '../helpers/paper-geometry-vitest-setup';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DialogueService } from '../../src/domain';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { useDesktopAutomation } from '../../src/renderer/shell/useDesktopAutomation';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema, type DesktopAutomationRendererRequest } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { buildProject, IDS } from '../unit/domain/testProject';

it('runs authorized production revisions through the mounted editor queue without stopping independent work', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-director-queue-'));
  const projectRoot = path.join(dir, 'queue.pandastage');
  await mkdir(projectRoot);
  const project = new DialogueService().create(buildProject(), {
    shotId: IDS.shot, speakerType: 'narrator', text: '原声', pointTimeMs: 250,
  });
  const dialogueId = project.shots[0]!.dialogues[0]!.id;
  editorProjectStore.open(projectRoot, project);
  const before = editorProjectStore.getSnapshot()!;
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 4 };
  const requests: DesktopAutomationRendererRequest[] = [];
  let receive: ((request: DesktopAutomationRendererRequest) => void) | undefined;
  const sender = { id: 7, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    requests.push(request);
    receive?.(request);
  } };
  const originalBridge = window.pandaStage;
  Object.defineProperty(window, 'pandaStage', { configurable: true, value: { desktopAutomation: {
    onRequest(handler: typeof receive) { receive = handler; return () => { receive = undefined; }; },
    respond(response: unknown) {
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, response);
    },
  } } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  function Harness() {
    useDesktopAutomation({ isBusy: () => false, previewDraft: () => false });
    return null;
  }
  let close: Awaited<ReturnType<typeof startDesktopAutomation>> | undefined;
  try {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    await act(async () => root.render(createElement(Harness)));
    close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: path.resolve('scripts/panda-live.cjs'),
      userData: dir, appVersion: 'test', getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
    const descriptor = (await readdir(dir)).find(file => file.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, descriptor));
    const { data: identity } = await run('session.info');
    const session = { sessionId: identity.sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId() };
    const unit = (id: string, target: object, value: string, maxCandidates = 2, dependsOn?: string[]) => ({
      id, dependsOn, revise: { goal: id, shotId: IDS.shot, target, select: 'chosen',
        candidates: [{ id: 'chosen', value }, { id: 'other', value: '另一版' }], budget: { maxCandidates, maxPlanningMs: 5000 } },
    });
    const operationId = randomUUID();
    await run('production.submit', { session, operationId, expectedRevision: before.revision, script: { units: [
      unit('title', { kind: 'shot-title' }, '合法返工'),
      unit('limited', { kind: 'dialogue-text', dialogueId }, '不可采纳', 1),
      unit('dependent', { kind: 'shot-title' }, '不得执行', 2, ['limited']),
      unit('independent', { kind: 'dialogue-text', dialogueId }, '独立返工'),
    ] } });
    const status = await vi.waitFor(async () => {
      const result = await run('production.status', { session, operationId });
      expect(result.data.status).not.toBe('running');
      return result;
    });
    expect(status.data).toMatchObject({ status: 'partial', steps: [
      { id: 'title', status: 'succeeded', revision: before.revision + 1, directorReviewId: expect.any(String) },
      { id: 'limited', status: 'failed', code: 'BUDGET_EXHAUSTED' },
      { id: 'dependent', status: 'blocked' },
      { id: 'independent', status: 'succeeded', revision: before.revision + 2, directorReviewId: expect.any(String) },
    ] });
    expect(requests.filter(request => request.command.name === 'director.unit.apply').map(request => request.productionOperationId))
      .toEqual([operationId, operationId, operationId]);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]).toMatchObject({
      name: '合法返工', dialogues: [{ id: dialogueId, text: '独立返工' }],
    });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    const stale = await run('production.submit', { session, operationId: randomUUID(), expectedRevision: before.revision,
      script: { units: [unit('stale', { kind: 'shot-title' }, '不应写入')] } });
    expect(stale.data).toMatchObject({ status: 'failed', steps: [
      { id: 'stale', status: 'failed', code: 'REVISION_CONFLICT' },
    ] });
    expect(requests.filter(request => request.command.name === 'director.unit.apply')).toHaveLength(3);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(before.revision + 2);
  } finally {
    close?.();
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    host.remove();
    Object.defineProperty(window, 'pandaStage', { configurable: true, value: originalBridge });
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
