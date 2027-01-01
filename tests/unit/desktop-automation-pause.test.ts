// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DesktopAutomationCard } from '../../src/renderer/shell/DesktopAutomationCard';
import { useDesktopAutomation } from '../../src/renderer/shell/useDesktopAutomation';
import { setDesktopAutomationPaused } from '../../src/renderer/shell/desktopAutomationPause';
import type { DesktopAutomationRendererRequest } from '../../src/shared/desktop-automation-api';
import { DialogueService } from '../../src/domain';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';

it('rechecks a dequeued rehearsal confirmation after loading, including a pause followed by resume', async () => {
  const saved = window.pandaStage;
  const respond = vi.fn();
  let receive!: (request: DesktopAutomationRendererRequest) => void;
  Object.defineProperty(window, 'pandaStage', { configurable: true, value: { desktopAutomation: {
    onRequest: (handler: typeof receive) => { receive = handler; return () => undefined; }, respond,
  } } });
  const root = createRoot(document.createElement('div'));
  const syncAssetImport = vi.fn(async () => undefined);
  function Harness() {
    useDesktopAutomation({ isBusy: () => false, previewDraft: () => false, syncAssetImport });
    return null;
  }
  const project = buildProject();
  editorProjectStore.open('C:/tmp/rehearsal.pandastage', project);
  const sessionId = crypto.randomUUID();
  const session = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const request = (command: DesktopAutomationRendererRequest['command']) => receive({
    appVersion: '0.1.0', requestId: crypto.randomUUID(), sessionId, deadlineMs: Date.now() + 5000,
    command,
  });
  try {
    await act(async () => { root.render(createElement(Harness)); });
    const before = editorProjectStore.getSnapshot();
    request({ name: 'rehearsal', session, action: {
      kind: 'start', expectedRevision: 0, goal: '试改镜头名', shotIds: [IDS.shot],
      variants: [{ label: 'A', operations: [{ name: 'shot.rename', shotId: IDS.shot, title: '新镜头名' }] }],
    } });
    expect(respond).toHaveBeenCalled();
    const { setId, candidates } = respond.mock.lastCall![0].result.data;
    const confirm = () => request({ name: 'rehearsal', session, action: {
      kind: 'confirm', setId, candidateId: candidates[0].id, expectedRevision: 0,
      observeAfter: { jobId: crypto.randomUUID(), shotId: IDS.shot, samples: { kind: 'frames', frameIndexes: [0] } },
    } });
    respond.mockClear();
    confirm();
    setDesktopAutomationPaused(true);
    setDesktopAutomationPaused(false);
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1), { timeout: 4000 });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(respond.mock.lastCall?.[0].result.code).toBe('PAUSED');
    confirm();
    window.dispatchEvent(new PointerEvent('pointerdown', { isPrimary: true, button: 0, pointerId: 5 }));
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(2));
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(syncAssetImport).not.toHaveBeenCalled();
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 5 }));
    confirm();
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(3));
    expect(respond.mock.lastCall?.[0].result).toMatchObject({ ok: true, data: { status: 'confirmed' } });
    expect(editorProjectStore.getSnapshot()?.project.shots[0]?.name).toBe('新镜头名');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(syncAssetImport).toHaveBeenCalledExactlyOnceWith(editorProjectStore.getSnapshot());
    confirm();
    editorProjectStore.open('C:/tmp/reopened.pandastage', project);
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(4));
    expect(respond.mock.lastCall?.[0].result.code).toBe('STALE_SESSION');
    expect(syncAssetImport).toHaveBeenCalledOnce();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally {
    setDesktopAutomationPaused(false);
    await act(async () => { root.unmount(); });
    editorProjectStore.clear();
    Object.defineProperty(window, 'pandaStage', { configurable: true, value: saved });
  }
});

it('cancels queued edits from the tool drawer, keeps reads available and does not replay on resume', async () => {
  const saved = window.pandaStage;
  const respond = vi.fn();
  let receive!: (request: DesktopAutomationRendererRequest) => void;
  Object.defineProperty(window, 'pandaStage', { configurable: true, value: { desktopAutomation: {
    status: async () => ({ protocol: 1, appVersion: '0.1.0', sessionFile: 'session.json', cliFile: 'panda-live.cjs' }),
    onRequest: (handler: typeof receive) => { receive = handler; return () => undefined; },
    respond,
  } } });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  let busy = true;
  function Harness() {
    useDesktopAutomation({ isBusy: () => busy, previewDraft: () => false,
      readTransport: () => ({ playback: busy ? 'preparing' : 'playing', previewOpen: !busy, save: 'saving' }) });
    return createElement(DesktopAutomationCard);
  }
  const base = { appVersion: '0.1.0', sessionId: crypto.randomUUID(), deadlineMs: Date.now() + 5000 };
  const send = (command: DesktopAutomationRendererRequest['command']) => {
    const requestId = crypto.randomUUID();
    receive({ ...base, requestId, command });
    return requestId;
  };
  const undo = { name: 'undo' as const, session: { sessionId: base.sessionId, projectId: crypto.randomUUID(), instanceId: 1 } };
  const click = (text: string) => {
    const button = [...container.querySelectorAll('button')].find(element => element.textContent === text);
    expect(button).toBeDefined();
    button!.click();
  };
  try {
    await act(async () => { root.render(createElement(Harness)); });
    const queued = send(undo);
    expect(respond).not.toHaveBeenCalled();
    await act(async () => { click('暂停自动化'); });
    const next = send(undo);
    const read = send({ name: 'query', target: { kind: 'project' } });
    expect(respond.mock.calls.map(([value]) => [value.requestId, value.result.ok ? 'ok' : value.result.code]))
      .toEqual([[queued, 'PAUSED'], [next, 'PAUSED'], [read, 'ok']]);
    expect(respond).toHaveBeenLastCalledWith({ requestId: read, result: { ok: true, data: expect.objectContaining({
      desktopAvailability: expect.objectContaining({ paused: true, hasProject: false, busy: true }),
      editor: expect.objectContaining({ playback: 'preparing', previewOpen: false, save: null }),
    }) } });
    busy = false;
    await act(async () => { click('恢复自动化'); });
    expect(respond).toHaveBeenCalledTimes(3);
    editorProjectStore.open('C:/tmp/availability.pandastage', buildProject());
    shotStore.select(IDS.shot);
    timelineUiStore.seek(250, 3000);
    const withProject = send({ name: 'query', target: { kind: 'project' } });
    expect(respond).toHaveBeenLastCalledWith({ requestId: withProject, result: { ok: true, data: expect.objectContaining({
      desktopAvailability: expect.objectContaining({ paused: false, hasProject: true, busy: false }),
      editor: { playback: 'playing', previewOpen: true, save: 'saving', shotId: IDS.shot, playheadMs: 250 },
    }) } });
    const afterResume = send(undo);
    await vi.waitFor(() => expect(respond).toHaveBeenLastCalledWith({
      requestId: afterResume, result: expect.objectContaining({ code: 'STALE_SESSION' }),
    }));
    expect(respond).toHaveBeenCalledTimes(5);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    editorProjectStore.clear();
    Object.defineProperty(window, 'pandaStage', { configurable: true, value: saved });
  }
});

it('acknowledges each idle write immediately and coalesces only presentation until the next read or input', async () => {
  const saved = window.pandaStage;
  const respond = vi.fn();
  let receive!: (request: DesktopAutomationRendererRequest) => void;
  Object.defineProperty(window, 'pandaStage', { configurable: true, value: { desktopAutomation: {
    onRequest: (handler: typeof receive) => { receive = handler; return () => undefined; }, respond,
  } } });
  const root = createRoot(document.createElement('div'));
  const synced: number[] = [];
  let finishSync!: () => void;
  const sync = new Promise<void>(resolve => { finishSync = resolve; });
  function Harness() {
    useDesktopAutomation({ isBusy: () => false, previewDraft: () => false,
      syncAssetImport: snapshot => { synced.push(snapshot.revision); return sync; } });
    return null;
  }
  const dialogueId = crypto.randomUUID();
  const project = new DialogueService({ createId: () => dialogueId }).create(buildProject(), {
    shotId: IDS.shot, text: 'Original', pointTimeMs: 500, speakerType: 'narrator',
  });
  editorProjectStore.open('C:/tmp/stream.pandastage', project);
  const sessionId = crypto.randomUUID();
  const session = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const send = (command: DesktopAutomationRendererRequest['command']) =>
    receive({ appVersion: '0.1.0', requestId: crypto.randomUUID(), sessionId, deadlineMs: Date.now() + 5000, command });
  const write = (expectedRevision: number) => {
    send({ name: 'dialogue.update', session, expectedRevision, shotId: IDS.shot, dialogueId, text: 'Line ' + expectedRevision });
    expect(respond.mock.lastCall?.[0].result).toMatchObject({ ok: true, data: { revision: expectedRevision + 1 } });
  };
  const revisions: number[] = [];
  const displayed: number[] = [];
  const off = editorProjectStore.subscribe(() => revisions.push(editorProjectStore.getSnapshot()!.revision));
  const toolbar = vi.fn();
  const offToolbar = editorProjectStore.subscribeHistoryPresentation(toolbar);
  const offView = editorProjectStore.subscribePresentation(() => displayed.push(editorProjectStore.getSnapshot()!.revision));
  try {
    await act(async () => { root.render(createElement(Harness)); });
    vi.useFakeTimers();
    write(0);
    write(1);
    expect(revisions).toEqual([1, 2]);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    expect(displayed).toEqual([]);
    expect(toolbar).not.toHaveBeenCalled();
    const captureId = crypto.randomUUID();
    receive({ appVersion: '0.1.0', requestId: captureId, sessionId, deadlineMs: Date.now() + 5000,
      command: { name: 'query', target: { kind: 'project' } }, captureProductionBaseline: true });
    vi.advanceTimersByTime(48);
    expect(displayed).toEqual([]);
    finishSync();
    await Promise.resolve();
    expect(synced).toEqual([2]);
    expect(respond.mock.lastCall?.[0]).toMatchObject({ requestId: captureId, result: { ok: true, data: { revision: 2 } } });
    expect(displayed).toEqual([]);
    send({ name: 'query', target: { kind: 'project' } });
    expect(respond.mock.lastCall?.[0].result).toMatchObject({ ok: true, data: { revision: 2 } });
    expect(displayed).toEqual([2]);
    expect(toolbar).toHaveBeenCalledTimes(1);
    write(2);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    expect(displayed).toEqual([2, 3]);
    write(3);
    vi.advanceTimersToNextFrame();
    expect(displayed).toEqual([2, 3]);
    vi.advanceTimersToNextFrame();
    expect(displayed).toEqual([2, 3, 4]);
    for (let i = 4; i < 12; i++) {
      write(i);
      vi.advanceTimersByTime(10);
    }
    expect(displayed).toEqual([2, 3, 4, 12]);
    write(12);
    editorProjectStore.undo();
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues[0]!.text).toBe('Line 11');
    vi.advanceTimersByTime(100);
    expect(displayed).toEqual([2, 3, 4, 12, 14]);
    const layer = editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find(item => item.id === IDS.layerAsset)!;
    for (const [expectedRevision, visible] of [[14, !layer.visible], [15, layer.visible]] as const) {
      send({ name: 'layer.edit', session, expectedRevision, shotId: IDS.shot, layerId: layer.id,
        edit: { kind: 'visibility', scope: 'base', visible } });
      expect(respond.mock.lastCall?.[0].result).toMatchObject({ ok: true, data: { revision: expectedRevision + 1 } });
    }
    expect(displayed.at(-1)).toBe(14);
    send({ name: 'query', target: { kind: 'project' } });
    expect(displayed.slice(-2)).toEqual([14, 16]);
  } finally {
    off();
    offView();
    offToolbar();
    editorProjectStore.clear();
    vi.useRealTimers();
    await act(async () => { root.unmount(); });
    Object.defineProperty(window, 'pandaStage', { configurable: true, value: saved });
  }
});
