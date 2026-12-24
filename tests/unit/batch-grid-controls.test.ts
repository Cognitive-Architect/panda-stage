// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { BatchGridControls } from '../../src/renderer/shell/BatchGridControls';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from './domain/testProject';
import { ShotService, type Project } from '../../src/domain';

it('registers, advances, releases and rebuilds the same plan number through the native grid route', async () => {
  const project = buildProject();
  editorProjectStore.open('batch-grid-controls.pandastage', project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const session = { sessionId: crypto.randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const submitObservation = vi.fn(async (_action: Parameters<NonNullable<ComponentProps<typeof BatchGridControls>['submitObservation']>>[0]) =>
    ({ ok: true as const, data: { revision: snapshot.revision, status: 'completed', playbackAvailable: false, candidates: [] } }));
  let preview: Project | undefined;
  let setId: string | undefined;
  const replies: Record<string, unknown>[] = [];
  const dispatch: ComponentProps<typeof BatchGridControls>['dispatch'] = task => {
    pending = task(async action => {
      const answer = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        sessionId: session.sessionId, requestId: crypto.randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
        command: { name: 'rehearsal', session, action },
      }), candidate => { preview = candidate; return true; });
      if (!answer.ok) throw new Error(answer.message);
      replies.push(answer.data);
      if (action.kind === 'start-batch') setId = action.planId;
      return answer.data;
    });
  };
  const release = async (id: string) => {
    const answer = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: crypto.randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { name: 'rehearsal', session, action: { kind: 'release', setId: id } },
    }), () => false);
    if (!answer.ok && answer.code !== 'NOT_FOUND') throw new Error(answer.message);
  };
  let pending: Promise<void> | undefined;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent === label)!;
  const click = (label: string) => act(async () => {
    expect(button(label).disabled).toBe(false);
    button(label).click();
    await pending;
  });
  try {
    await act(async () => root.render(createElement(BatchGridControls, {
      shot: project.shots[0]!, fps: project.fps, revision: snapshot.revision, disabled: false, dispatch, release, session, submitObservation,
    })));
    const choose = (label: string, value: string) => act(async () => {
      const select = [...host.querySelectorAll('label')].find(item => item.textContent?.startsWith(label))!.querySelector('select')!;
      select.value = value; select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await choose('图片', IDS.layerAsset);
    await choose('取样方式', 'random');
    await click('登记批量计划');
    expect(replies[0]).toMatchObject({ total: 4, pending: 4, sampling: { kind: 'random', seed: 1, count: 4 } });
    await click('推进本页最多八项');
    expect(host.textContent).toContain('就绪 4');
    await click('按本轮预算初选');
    expect(replies.at(-1)).toMatchObject({ status: 'batch-shortlist', ranking: { pixelCapture: false, measurement: { newMeasurements: expect.any(Number) } } });
    expect(host.textContent).toContain('未查声画不计通过');
    const proposed = (replies.at(-1)!.ranking as { observationProposal: { nextKeyframe: { action: Record<string, unknown> } } }).observationProposal.nextKeyframe.action;
    expect(submitObservation).not.toHaveBeenCalled();
    await click('取初选关键画格');
    expect(submitObservation).toHaveBeenCalledTimes(1);
    expect(submitObservation).toHaveBeenCalledWith({ ...proposed, jobId: expect.any(String) });
    await click('仅重排已有实测');
    expect(replies.at(-1)).toMatchObject({ ranking: { measurement: { newMeasurements: 0, maxNewMeasurements: 0 } } });
    expect(submitObservation).toHaveBeenCalledTimes(1);
    await click('预览方案 1');
    const expected = preview!.shots[0]!;
    const initialRow = (replies.find(reply => reply.status === 'batch-status')!.rows as { id: string }[])[0]!;
    await click('释放方案 1 预览');
    expect(host.textContent).toContain('预览已释放');
    await click('重建方案 1');
    const rebuilt = replies.filter(reply => reply.status === 'batch-progress').at(-1)!;
    expect(rebuilt).toMatchObject({ ready: 4, rows: [{ id: expect.not.stringContaining(initialRow.id), status: 'ready', gridRow: { number: 1 } }] });
    await click('预览方案 1');
    expect(preview!.shots[0]).toEqual(expected);
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    editorProjectStore.editProject(value => ({ ...value, name: '后续手修' }), 'human');
    await act(async () => root.render(createElement(BatchGridControls, {
      shot: project.shots[0]!, fps: project.fps, revision: editorProjectStore.getSnapshot()!.revision, disabled: false, dispatch, release,
    })));
    expect(host.textContent).toContain('工程修订已变化');
    expect(button('预览方案 1').disabled).toBe(true);
    expect(button('释放方案 1 预览').disabled).toBe(true);
    await click('结束整组（不再可重建）');
    expect(host.querySelector('[aria-label="批量计划结果"]')).toBeNull();
  } finally {
    if (setId) {
      dispatch(run => run({ kind: 'release', setId: setId! }).then(() => undefined, () => undefined));
      await pending;
    }
    await act(async () => root.unmount());
    host.remove(); vi.unstubAllGlobals();
  }
});


it.each(['registered', 'late-start', 'late-status'] as const)('releases only its private grid after a same-session shot switch (%s)', async phase => {
  const project = new ShotService().create(buildProject(), { name: '第二镜', durationMs: 3000 });
  editorProjectStore.open('batch-grid-switch.pandastage', project);
  const initial = editorProjectStore.getSnapshot()!;
  const session = { sessionId: crypto.randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const native = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId: session.sessionId, requestId: crypto.randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
    command: { name: 'rehearsal', session, action },
  }), () => false);
  const independent = crypto.randomUUID();
  expect(native({ kind: 'start-batch', planId: independent, expectedRevision: initial.revision, goal: '独立 Agent 排练', shotIds: [IDS.shot],
    variants: [{ label: '独立', operations: [{ name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset,
      edit: { kind: 'upsert', timeMs: 0, values: { 'transform.offsetX': 1 } } }] }] })).toMatchObject({ ok: true });
  let ownedId: string | undefined, pending: Promise<void> | undefined;
  let resume!: () => void;
  const wait = new Promise<void>(resolve => { resume = resolve; });
  const calls: string[] = [];
  const release = async (setId: string) => {
    calls.push(setId);
    const response = native({ kind: 'release', setId });
    if (!response.ok) throw new Error(response.message);
  };
  const dispatch: ComponentProps<typeof BatchGridControls>['dispatch'] = task => {
    pending = task(async action => {
      const answer = native(action);
      if (!answer.ok) throw new Error(answer.message);
      if (action.kind === 'start-batch') ownedId = action.planId;
      if (phase === 'late-start' && action.kind === 'start-batch' || phase === 'late-status' && action.kind === 'batch-status') await wait;
      return answer.data;
    });
  };
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const render = (index: number) => act(async () => root.render(createElement(BatchGridControls, {
    key: project.shots[index]!.id, shot: project.shots[index]!, fps: project.fps, revision: initial.revision,
    disabled: false, dispatch, release,
  })));
  try {
    await render(0);
    const button = [...host.querySelectorAll('button')].find(item => item.textContent === '登记批量计划')!;
    await act(async () => { button.click(); if (phase === 'registered') await pending; });
    expect(ownedId).toBeTruthy();
    expect(native({ kind: 'batch-status', setId: ownedId! })).toMatchObject({ ok: true, data: { total: 6, pending: 6 } });
    await render(1);
    resume();
    await act(async () => { await pending; });
    expect(calls).toEqual([ownedId]);
    expect(native({ kind: 'batch-status', setId: ownedId! })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    // The removed reservation no longer occupies the native set/plan budget;
    // an independent Agent's group in this same project/session survives.
    expect(native({ kind: 'batch-status', setId: independent })).toMatchObject({ ok: true, data: { total: 1, pending: 1 } });
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally {
    resume();
    await act(async () => { await pending; root.unmount(); });
    native({ kind: 'release', setId: independent });
    host.remove(); vi.unstubAllGlobals();
  }
});
