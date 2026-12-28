// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { BatchGridControls } from '../../src/renderer/shell/BatchGridControls';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { screeningObservationScope } from '../../src/shared/screening-observation-coverage';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from './domain/testProject';
import { ShotService, type Project } from '../../src/domain';

it('registers, advances, releases and rebuilds the same plan number through the native grid route', async () => {
  const project = buildProject();
  editorProjectStore.open('batch-grid-controls.pandastage', project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const session = { sessionId: crypto.randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const submitObservation = vi.fn<NonNullable<ComponentProps<typeof BatchGridControls>['submitObservation']>>().mockResolvedValue(
    { ok: true, data: { revision: snapshot.revision, status: 'completed', playbackAvailable: false, candidates: [] } });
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

it('requires an explicit saved initial screening and one budgeted native observation before reconciling its original job', async () => {
  const project = buildProject();
  editorProjectStore.open('batch-grid-budget-controls.pandastage', project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const session = { sessionId: crypto.randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  type Action = Parameters<NonNullable<ComponentProps<typeof BatchGridControls>['submitObservation']>>[0];
  let pending: Promise<void> | undefined, retainedId: string | undefined, setId: string | undefined;
  let submitted: Action | undefined, rejectedId: string | undefined;
  const calls: string[] = [];
  const native = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId: session.sessionId, requestId: crypto.randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
    command: { name: 'rehearsal', session, action },
  }), () => false);
  const dispatch: ComponentProps<typeof BatchGridControls>['dispatch'] = task => {
    pending = task(async action => {
      calls.push(action.kind);
      if (action.kind === 'batch-screening-recall') return { status: 'screening-recalled', receipt: { generation: 1 } };
      if (action.kind === 'batch-screening-observation') {
        expect(action.jobId).toBe(submitted?.jobId); expect(action.receiptId).toBe(retainedId);
        if (action.jobId === rejectedId) throw Error('没有该初选观察预约。');
        return { imageLimit: 24, timeLimitMs: 60_000, reservedPictures: 24, acquiredPictures: 24, elapsedMs: 300,
          stopReason: 'image-budget', jobs: [{ jobId: submitted!.jobId, status: 'historical-verified-bytes' }] };
      }
      const result = native(action);
      if (!result.ok) throw Error(result.message);
      if (action.kind === 'start-batch') setId = action.planId;
      if (action.kind === 'batch-shortlist' && action.retainScreening) {
        retainedId = action.retainScreening.receiptId;
        // Renderer fixture supplies real native ranking; mock only Main's
        // persistence/public proxy envelope, independently covered on disk.
        return { ...result.data, screeningReceiptId: retainedId, restartCheckpoint: 'retained' };
      }
      return result.data;
    });
  };
  const submitObservation = vi.fn<NonNullable<ComponentProps<typeof BatchGridControls>['submitObservation']>>(async action => {
    submitted = action;
    if (!rejectedId) {
      rejectedId = action.jobId;
      return { ok: false, code: 'UNAVAILABLE', message: '预算不允许这一请求',
        screeningAdmission: { jobId: action.jobId, status: 'not-admitted' } };
    }
    return { ok: true, data: { revision: snapshot.revision, status: 'running', playbackAvailable: false, candidates: [] } };
  });
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const status = vi.fn(async (request: { jobId: string; operation: string }) => {
    expect(request.operation).toBe('status');
    expect(request.jobId).toBe(submitted?.jobId);
    return { ok: true, data: { jobId: request.jobId, status: 'completed', screeningSettlement: 'outcome-unknown', revision: snapshot.revision, playbackAvailable: false,
      candidates: submitted!.candidateVersions!.map(row => ({ ...row, label: '候选', completedFrames: 1,
        totalFrames: 1, retainedFrameCount: 1, missing: [] })) } };
  });
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsalObservationControl: status } });
  const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent === label);
  const click = (label: string) => act(async () => {
    const target = button(label)!;
    expect(target.disabled).toBe(false); target.click();
    await pending;
  });
  try {
    await act(async () => root.render(createElement(BatchGridControls, {
      shot: project.shots[0]!, fps: project.fps, revision: snapshot.revision, disabled: false, dispatch, session, submitObservation,
      release: async id => { native({ kind: 'release', setId: id }); },
    })));
    const select = [...host.querySelectorAll('label')].find(item => item.textContent?.startsWith('图片'))!.querySelector('select')!;
    await act(async () => { select.value = IDS.layerAsset; select.dispatchEvent(new Event('change', { bubbles: true })); });
    await click('登记批量计划'); await click('推进本页最多八项');
    const toggle = [...host.querySelectorAll('label')].find(item => item.textContent?.includes('留存初选并启用累计观察预算'))!.querySelector('input')!;
    await act(async () => toggle.click());
    await click('按本轮预算初选');
    expect(retainedId).toBeTruthy();
    expect(submitObservation).not.toHaveBeenCalled();
    expect(button('连续对照')).toBeUndefined();
    await click('取初选关键画格');
    expect(submitObservation).toHaveBeenCalledTimes(1);
    expect(submitted).toMatchObject({ kind: 'observe', setId, screening: { receiptId: retainedId, imageLimit: 24, timeLimitMs: 60_000 },
      candidateVersions: expect.arrayContaining([expect.objectContaining({ version: 1 })]) });
    expect(button('取初选关键画格')).toBeUndefined();
    expect(host.textContent).toContain('原观察任务待核验');
    await click('核对原观察任务');
    expect(calls.filter(call => call === 'batch-screening-observation')).toHaveLength(1);
    expect(submitObservation).toHaveBeenCalledTimes(1);
    // Known refusal and exact no-journal confirmation returns to ready.
    // A fresh explicit click, not an automatic retry, creates a different ID.
    await click('取初选关键画格');
    expect(submitObservation).toHaveBeenCalledTimes(2);
    expect(submitted?.jobId).not.toBe(rejectedId);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    expect(status).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('原任务已核对可读画格');
    expect(host.textContent).toContain('原观察预算结果待核验');
    expect(host.textContent).toContain(submitted!.jobId);
    expect(button('取初选关键画格')).toBeUndefined();
    await click('核对原观察任务');
    expect(calls.filter(call => call === 'batch-screening-observation')).toHaveLength(2);
    expect(host.textContent).toContain('累计画格已到上限');
    expect(button('取初选关键画格')).toBeUndefined();
    expect(submitObservation).toHaveBeenCalledTimes(2);
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  } finally {
    await act(async () => root.unmount());
    host.remove(); vi.unstubAllGlobals(); editorProjectStore.clear();
  }
});

it('offers only two new candidates after a real native rerank overlaps three acquired keyframes', async () => {
  const project = buildProject();
  editorProjectStore.open('batch-grid-overlap.pandastage', project);
  const initial = editorProjectStore.getSnapshot()!;
  const session = { sessionId: crypto.randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const native = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId: session.sessionId, requestId: crypto.randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
    command: { name: 'rehearsal', session, action },
  }), () => false);
  type Observe = Parameters<NonNullable<ComponentProps<typeof BatchGridControls>['submitObservation']>>[0];
  const jobs: { jobId: string; shotId: string; status: string; frameIndexes: number[];
    candidateVersions: { id: string; version: number }[]; continuous: boolean; observationScope: string;
    evidence: { elapsedMs: number; status: 'completed'; candidates: { id: string; version: number; frames: { timeMs: number; sha256: string }[] }[] } }[] = [];
  const budget = () => ({ imageLimit: 24, timeLimitMs: 60_000,
    reservedPictures: jobs.reduce((n, job) => n + job.candidateVersions.length, 0),
    acquiredPictures: jobs.reduce((n, job) => n + job.candidateVersions.length, 0),
    elapsedMs: jobs.length, stopReason: 'ready', jobs });
  let pending: Promise<void> | undefined, setId: string | undefined, receiptId: string | undefined;
  const ranks: { recommendations: { id: string }[] }[] = [];
  const dispatch: ComponentProps<typeof BatchGridControls>['dispatch'] = task => {
    pending = task(async action => {
      if (action.kind === 'batch-screening-recall') {
        expect(action.receiptId).toBe(receiptId);
        return { status: 'screening-recalled', receipt: { generation: ranks.length }, ...(jobs.length && { observationBudget: budget() }) };
      }
      if (action.kind === 'batch-screening-observation') {
        expect(action.jobId).toBe(jobs.at(-1)?.jobId);
        return budget();
      }
      const result = native(action);
      if (!result.ok) throw Error(result.message);
      if (action.kind === 'start-batch') setId = action.planId;
      if (action.kind === 'batch-shortlist' && action.retainScreening) {
        receiptId = action.retainScreening.receiptId;
        ranks.push(result.data as unknown as { recommendations: { id: string }[] });
        return { ...result.data, screeningReceiptId: receiptId, restartCheckpoint: 'retained' };
      }
      return result.data;
    });
  };
  let partialOnce = false;
  const submitObservation = vi.fn(async (action: Observe) => {
    expect(action.samples?.kind).toBe('frames');
    const frames = action.samples?.kind === 'frames' ? action.samples.frameIndexes : [];
    const candidateVersions = action.candidateVersions!;
    jobs.push({ jobId: action.jobId, shotId: action.shotId, status: 'historical-verified-bytes',
      frameIndexes: frames, continuous: false, candidateVersions, observationScope: screeningObservationScope(action),
      evidence: { elapsedMs: 1, status: 'completed', candidates: candidateVersions.map(version => ({
        ...version, frames: (partialOnce && version.id === candidateVersions.at(-1)?.id ? [] : frames).map(frame => ({ timeMs: frameTimeMs(frame, project.fps), sha256: 'a'.repeat(64) })),
      })) } });
    partialOnce = false;
    return { ok: true as const, data: { revision: initial.revision, status: 'completed', playbackAvailable: false,
      candidates: candidateVersions.map(version => ({ ...version, label: '候选', completedFrames: 1, totalFrames: 1, retainedFrameCount: 1, missing: [] })) } };
  });
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent === label);
  const click = (label: string) => act(async () => {
    const target = button(label)!; expect(target.disabled).toBe(false); target.click(); await pending;
  });
  const input = (label: string) => [...host.querySelectorAll('label')].find(item => item.textContent?.startsWith(label))!.querySelector('input')!;
  const fill = (label: string, value: string) => act(async () => {
    const element = input(label);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
  try {
    await act(async () => root.render(createElement(BatchGridControls, {
      shot: project.shots[0]!, fps: project.fps, revision: initial.revision, disabled: false, dispatch, session, submitObservation,
      release: async id => { native({ kind: 'release', setId: id }); },
    })));
    const select = [...host.querySelectorAll('label')].find(item => item.textContent?.startsWith('图片'))!.querySelector('select')!;
    await act(async () => { select.value = IDS.layerAsset; select.dispatchEvent(new Event('change', { bubbles: true })); });
    await fill('横向偏移值', '10,20,30,40,50,60,70'); await fill('纵向偏移值', '');
    await click('登记批量计划'); await click('推进本页最多八项');
    const toggle = [...host.querySelectorAll('label')].find(item => item.textContent?.includes('留存初选并启用累计观察预算'))!.querySelector('input')!;
    await act(async () => toggle.click());
    await fill('目标舞台 X', '510');
    await fill('连续几版无改善', '1');
    await click('按本轮预算初选');
    expect(host.textContent).toContain('最佳误差未再降低，已暂停');
    expect(ranks.at(-1)).toMatchObject({ ranking: { measurement: { newMeasurements: 2, reusedMeasurements: 0 } } });
    expect(submitObservation).not.toHaveBeenCalled();
    await fill('连续几版无改善', '');
    await fill('目标舞台 X', '520');
    await click('按本轮预算初选');
    expect(ranks.at(-1)).toMatchObject({ ranking: { measurement: { newMeasurements: 5, reusedMeasurements: 2 } } });
    await click('取初选关键画格');
    await click('核对原观察任务');
    expect(submitObservation).toHaveBeenCalledTimes(1);
    await fill('目标舞台 X', '570');
    await click('仅重排已有实测');
    const first = new Set(ranks[1]!.recommendations.map(row => row.id));
    const second = ranks[2]!.recommendations.map(row => row.id);
    expect(second.filter(id => first.has(id))).toHaveLength(3);
    expect(host.textContent).toContain('本轮 3 个方案的关键画格已核验');
    await click('取初选关键画格');
    expect(submitObservation).toHaveBeenCalledTimes(2);
    expect(submitObservation.mock.calls[1]![0].candidateIds).toEqual(second.filter(id => !first.has(id)));
    await click('核对原观察任务');
    expect(budget().acquiredPictures).toBe(7);
    expect(button('取初选关键画格')).toBeUndefined();
    const neighbors = [...host.querySelectorAll('label')].find(item => item.textContent?.includes('同时检查前后相邻画格'))!.querySelector('input')!;
    await act(async () => neighbors.click());
    await click('仅重排已有实测');
    expect(host.textContent).toContain('部分已有画格 5 个方案');
    partialOnce = true;
    await click('取初选关键画格');
    expect(submitObservation.mock.calls[2]![0].samples).toEqual({ kind: 'frames', frameIndexes: [1] });
    await click('核对原观察任务');
    expect(host.textContent).toContain('本轮 4 个方案的关键画格已核验');
    expect(host.textContent).toContain('部分已有画格 1 个方案');
    await click('取初选关键画格');
    expect(submitObservation.mock.calls[3]![0]).toMatchObject({
      candidateIds: [submitObservation.mock.calls[2]![0].candidateIds.at(-1)], samples: { kind: 'frames', frameIndexes: [1] },
    });
    await click('核对原观察任务');
    expect(button('取初选关键画格')).toBeUndefined();
    expect(editorProjectStore.getSnapshot()).toBe(initial);
  } finally {
    if (setId) native({ kind: 'release', setId });
    await act(async () => root.unmount());
    host.remove(); vi.unstubAllGlobals(); editorProjectStore.clear();
  }
});

it('does not replay an unresolved cast confirmation across unmount and can open a new plan after the exact native receipt', async () => {
  const fixture = buildProject(), actor = fixture.characters[0]!, voice = fixture.voiceProfiles[0]!;
  const otherId = crypto.randomUUID(), voiceId = crypto.randomUUID();
  const project = { ...fixture, characters: [...fixture.characters, { ...actor, id: otherId, name: '第二演员', defaultVoiceProfileId: voiceId }],
    voiceProfiles: [...fixture.voiceProfiles, { ...voice, id: voiceId, characterId: otherId }] };
  editorProjectStore.open('casting-grid-receipt.pandastage', project);
  const initial = editorProjectStore.getSnapshot()!;
  const session = { sessionId: crypto.randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const native = (action: object) =>
    executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: crypto.randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { name: 'rehearsal', session, action },
    }), () => true);
  let pending: Promise<void> | undefined;
  const dispatch: ComponentProps<typeof BatchGridControls>['dispatch'] = task => {
    pending = task(async action => {
      const result = native(action);
      if (!result.ok) throw Error(result.message);
      return result.data;
    });
  };
  const release = vi.fn(async (setId: string) => { native({ kind: 'release', setId }); });
  const confirm = vi.fn(async (command: { action: Parameters<typeof native>[0] }) => {
    const result = native(command.action);
    expect(result).toMatchObject({ ok: true, data: { status: 'confirmed' } });
    throw Error('reply lost after native confirmation');
  });
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: confirm } });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  let root = createRoot(host);
  const render = async () => {
    const now = editorProjectStore.getSnapshot()!;
    await act(async () => root.render(createElement(BatchGridControls, { shot: now.project.shots[0]!, fps: project.fps, revision: now.revision,
      disabled: false, dispatch, release, session, characters: project.characters, assets: project.assets })));
  };
  const checkbox = (label: string) => [...host.querySelectorAll('label')].find(item => item.textContent === label)!.querySelector('input')!;
  const button = (label: string) => [...document.querySelectorAll('button')].find(item => item.textContent === label)!;
  const click = (label: string) => act(async () => { expect(button(label).disabled).toBe(false); button(label).click(); await pending; });
  try {
    await render();
    await act(async () => checkbox('加入选角轴').click());
    await act(async () => checkbox('熊猫').click());
    await act(async () => checkbox('第二演员').click());
    await click('登记批量计划');
    await click('推进本页最多八项');
    await click('预览方案 7');
    await click('采纳方案 7');
    await click('采纳方案');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('原选角采纳待核对');
    await act(async () => root.unmount());
    expect(release).not.toHaveBeenCalled();
    root = createRoot(host);
    await render();
    expect(button('登记批量计划').disabled).toBe(true);
    await click('补查原选角采纳回执');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain('原选角采纳待核对');
    expect(button('登记批量计划').disabled).toBe(false);
    expect(editorProjectStore.getSnapshot()!.revision).toBeGreaterThan(initial.revision);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)?.source)
      .toMatchObject({ kind: 'character', characterId: otherId });
  } finally {
    await act(async () => root.unmount());
    host.remove(); vi.unstubAllGlobals(); editorProjectStore.clear();
  }
});

it('registers a named wardrobe axis with an exact actor and accepted-member lock through the existing grid controls', async () => {
  const base=buildProject(), actor=base.characters[0]!;
  if(actor.mode!=='single-image') throw Error('fixture');
  const skinA=crypto.randomUUID(),skinB=crypto.randomUUID(),other=crypto.randomUUID(),sceneA=crypto.randomUUID(),sceneB=crypto.randomUUID();
  const sceneSource=base.assets.find(row=>row.id===IDS.assetBg);
  if(sceneSource?.kind!=='image') throw Error('fixture');
  const source=base.shots[0]!.layers.find(row=>row.id===IDS.layerChar)!;
  const project={...base,assets:[...base.assets.map(row=>row.id===IDS.assetBg?{...row,sha256:'a'.repeat(64)}:row),
      {...sceneSource,id:sceneA,name:'黄昏布景',relativePath:'dusk.png',usage:'background' as const,sha256:'b'.repeat(64)},
      {...sceneSource,id:sceneB,name:'清晨布景',relativePath:'dawn.png',usage:'background' as const,sha256:'c'.repeat(64)}],characters:[{...actor,defaultSkinId:skinA,skins:[{id:skinA,name:'红衣',whole:{assetId:IDS.assetChar,framing:{width:640,height:640,scale:1,offsetX:0,offsetY:0}},expressionImages:{[IDS.expressionNormal]:IDS.assetChar}},
    {id:skinB,name:'蓝衣',whole:{assetId:IDS.assetChar2,framing:{width:640,height:640,scale:1,offsetX:0,offsetY:0}},expressionImages:{[IDS.expressionNormal]:IDS.assetChar2}}]}],
    shots:[{...base.shots[0]!,layers:[...base.shots[0]!.layers,{...source,id:other,name:'已选群演',zIndex:3}]}]};
  editorProjectStore.open('wardrobe-grid-controls.pandastage',project);
  const snapshot=editorProjectStore.getSnapshot()!,session={sessionId:crypto.randomUUID(),projectId:project.id,instanceId:editorProjectStore.getProjectInstanceId()!};
  const calls: unknown[]=[];
  let pending:Promise<void>|undefined, shown:Project|undefined;
  const native=async(action:unknown)=>{
    calls.push(action);
    const result=executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({sessionId:session.sessionId,requestId:crypto.randomUUID(),
      deadlineMs:Date.now()+5000,appVersion:'test',command:{name:'rehearsal',session,action}}),candidate=>{shown=candidate;return true;});
    if(!result.ok) throw Error(result.message);return result.data;
  };
  const host=document.body.appendChild(document.createElement('div')),root=createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const button=(name:string)=>[...host.querySelectorAll('button')].find(row=>row.textContent===name)!;
  const click=async(name:string)=>act(async()=>{button(name).click();await pending;});
  const label=(name:string)=>[...host.querySelectorAll('label')].find(row=>row.textContent===name)!;
  const check=async(name:string)=>act(async()=>label(name).querySelector('input')!.click());
  try{
    await act(async()=>root.render(createElement(BatchGridControls,{shot:snapshot.project.shots[0]!,fps:project.fps,revision:snapshot.revision,disabled:false,
      characters:snapshot.project.characters,assets:project.assets,session,dispatch:task=>{pending=task(native);},release:async setId=>{await native({kind:'release',setId});}})));
    await check('加入衣着轴');await check('红衣');await check('蓝衣');await check('已选群演');
    await check('加入背景轴');await check('黄昏布景');await check('清晨布景');
    expect(button('登记批量计划').disabled).toBe(false);
    await click('登记批量计划');
    expect(calls).toContainEqual(expect.objectContaining({kind:'start-batch',grid:expect.objectContaining({axes:expect.arrayContaining([
      {kind:'casting-skin',label:'衣着',shotId:IDS.shot,layerId:IDS.layerChar,characterId:actor.id,values:[skinA,skinB]},
      {kind:'artwork-source',label:'背景',shotId:IDS.shot,layerId:IDS.layerBg,originalAssetId:IDS.assetBg,sceneBackground:true,values:[sceneA,sceneB]},
    ])}),lockedPaths:expect.arrayContaining([[{field:'shots'},{id:IDS.shot},{field:'layers'},{id:other}]])}));
    await click('推进本页最多八项');await click('预览方案 1');
    expect(shown?.shots[0]!.layers.find(row=>row.id===other)).toEqual(snapshot.project.shots[0]!.layers.find(row=>row.id===other));
    expect(shown?.shots[0]!.layers.find(row=>row.id===IDS.layerChar)?.characterAppearance?.skinId).toBe(skinA);
    expect(shown?.shots[0]!.layers.find(row=>row.id===IDS.layerBg)?.source).toEqual({kind:'asset',assetId:sceneA});
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    await click('结束整组（不再可重建）');
  }finally{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();editorProjectStore.clear();}
});
