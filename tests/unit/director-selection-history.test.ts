// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { z } from 'zod';
import type { DesktopDirectorCommandSchema } from '../../src/shared/desktop-automation-director-api';
import type { DesktopAutomationResult } from '../../src/shared/desktop-automation-api';
import { createDirectorReceiptChecks } from '../../src/renderer/shell/directorReceiptChecks';
import { DirectorSelectionHistory } from '../../src/renderer/shell/DirectorSelectionHistory';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { scenePreviewStore } from '../../src/renderer/stores/scenePreviewStore';
import { prepareDirectorReview } from '../../src/renderer/shell/desktopAutomationDirector';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { buildProject, IDS } from './domain/testProject';

type Command = z.infer<typeof DesktopDirectorCommandSchema>;

it('keeps saved takes separate and drops a pending take when returning to adoptions', async () => {
  const shotId = IDS.shot;
  const old = buildProject(), next = structuredClone(old);
  next.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.x += 25;
  editorProjectStore.open('/acts', next);
  const revision = editorProjectStore.getSnapshot()!.revision;
  const session = { projectId: next.id, sessionId: crypto.randomUUID(), instanceId: editorProjectStore.getProjectInstanceId()! };
  const savedPerformance = { layerId: IDS.layerAsset, savedAt: 1577836800000, kind: 'motion', timeMs: 958 };
  const receipt = { ...prepareDirectorReview(old, next, [shotId], '麻袋 · 动作'), savedPerformance };
  const reviewId = receipt.id;
  const send = vi.fn(async ({ action }: Command): Promise<DesktopAutomationResult> => {
    if (action.kind === 'list') return { ok: true, data: { reviews: action.savedShotId === shotId ? [{
      reviewId, title: '麻袋 · 动作', shotIds: [shotId], status: 'recorded',
      savedPerformance,
    }] : [] } };
    if (action.kind === 'reverse' && action.preview) return { ok: true, data: {
      status: 'preview', revision, reviewId, selections: [], conflicts: [], wouldChange: true, savedTake: receipt,
    } };
    throw new Error('unexpected write');
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: send } });
  const host = document.createElement('div');
  const root = createRoot(host);
  const click = async (text: string) => act(async () => {
    const button = [...host.querySelectorAll('button')].find(item => item.textContent === text);
    expect(button).toBeDefined();
    button!.click();
  });
  try {
    await act(async () => root.render(createElement(DirectorSelectionHistory, { session, revision, shotId,
      receiptChecks: createDirectorReceiptChecks(session.instanceId), blocked: false })));
    await click('已存动作');
    expect(host.textContent).toContain('麻袋 · 动作');
    expect(host.textContent).toContain('第 23 帧');
    await click('查看改前');
    expect(host.textContent).toContain('取回旧动作');
    const live = () => scenePreviewStore.getSnapshot()?.previewProject.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.x;
    expect(live()).toBe(500);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(958);
    expect(editorProjectStore.getSnapshot()?.project.shots).toEqual(next.shots);
    await click('看现在');
    expect(live()).toBe(525);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="回看下一帧"]')!.click());
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(1000);
    await click('看改前');
    expect(live()).toBe(500);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(1000);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="回看上一帧"]')!.click());
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(958);
    await click('采纳历史');
    expect(live()).toBeUndefined();
    expect(host.textContent).not.toContain('取回旧动作');
    expect(host.textContent).not.toContain('麻袋');
  } finally { await act(async () => root.unmount()); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});

it('drops a previous confirmation on failed record switch, page change and a late preview of another Shot scope', async () => {
  const shotId = crypto.randomUUID();
  const secondShotId = crypto.randomUUID();
  const a = crypto.randomUUID(), b = crypto.randomUUID();
  const session = { projectId: crypto.randomUUID(), sessionId: crypto.randomUUID(), instanceId: 2 };
  const rows = [{ reviewId: a, title: '记录甲' }, { reviewId: b, title: '记录乙' }].map(review =>
    ({ ...review, shotIds: [shotId, secondShotId], status: 'recorded' }));
  const preview = (reviewId: string): DesktopAutomationResult => ({ ok: true, data: {
    status: 'preview', revision: 4, reviewId, selections: [], conflicts: [], wouldChange: true,
  } });
  let settleLate: ((result: DesktopAutomationResult) => void) | undefined;
  let late = false;
  const send = vi.fn(async ({ action }: Command): Promise<DesktopAutomationResult> => {
    if (action.kind === 'list') {
      if (action.afterReviewId) return { ok: false, code: 'UNAVAILABLE', message: '翻页失败' };
      return { ok: true, data: { reviews: rows, nextReviewId: b } };
    }
    if (action.kind !== 'reverse' || !action.preview) throw new Error('Unexpected edit');
    if (late) return new Promise(resolve => { settleLate = resolve; });
    return action.reviewId === a ? preview(a) : { ok: false, code: 'UNAVAILABLE', message: '乙预览失败' };
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: send } });
  const receiptChecks = createDirectorReceiptChecks(session.instanceId);
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = (active = shotId) => root.render(createElement(DirectorSelectionHistory, { session, receiptChecks, revision: 4, shotId: active, blocked: false }));
  const buttons = (text: string) => [...host.querySelectorAll('button')].filter(button => button.textContent === text);
  const click = async (label: string, index = 0) => { await act(async () => buttons(label)[index]!.click()); };
  try {
    await act(async () => render());
    await click('采纳历史');
    await click('预览撤回');
    expect(buttons('确认撤回')).toHaveLength(1);
    await click('预览撤回', 1);
    expect(host.textContent).toContain('乙预览失败');
    expect(buttons('确认撤回')).toHaveLength(0);

    await click('预览撤回');
    expect(buttons('确认撤回')).toHaveLength(1);
    await click('下一页');
    expect(host.textContent).toContain('翻页失败');
    expect(buttons('确认撤回')).toHaveLength(0);

    await click('首页');
    late = true;
    await click('预览撤回');
    expect(settleLate).toBeDefined();
    await act(async () => render(secondShotId));
    await act(async () => render());
    await act(async () => settleLate!(preview(a)));
    expect(buttons('确认撤回')).toHaveLength(0);
    expect(send.mock.calls.every(([command]) => command.action.kind === 'list' ||
      (command.action.kind === 'reverse' && command.action.preview))).toBe(true);
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals(); }
});

it.each([
  { result: { ok: false, code: 'NOT_FOUND', message: 'No receipt' } as const, notice: '请重新预览' },
  { result: { ok: true, data: { status: 'reversed', changed: false } } as const, notice: '没有生成回执' },
  { result: { ok: true, data: { status: 'reversed', changed: false, directorReviewStatus: 'recorded' } } as const,
    notice: '已找到本次操作的回执' },
])('rechecks an uncertain write with the original operation ID in receipt-only mode ($notice)', async ({ result, notice }) => {
  const shotId = crypto.randomUUID(), reviewId = crypto.randomUUID();
  const session = { projectId: crypto.randomUUID(), sessionId: crypto.randomUUID(), instanceId: 3 };
  const send = vi.fn(async ({ action, expectedRevision }: Command): Promise<DesktopAutomationResult> => {
    if (action.kind === 'list') return { ok: true, data: { reviews: [{ reviewId, shotIds: [shotId], status: 'recorded' }] } };
    if (action.kind === 'reverse' && action.preview) return { ok: true, data: {
      status: 'preview', revision: expectedRevision, reviewId, selections: [], conflicts: [], wouldChange: true,
    } };
    if (action.kind === 'reverse' && action.receiptOnly) return result;
    return { ok: false, code: 'UNAVAILABLE', message: '连接未能建立' };
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: send } });
  const receiptChecks = createDirectorReceiptChecks(session.instanceId);
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = (revision: number) => root.render(createElement(DirectorSelectionHistory, { session, receiptChecks, revision, shotId, blocked: false }));
  const click = async (label: string) => {
    await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === label)!.click());
  };
  try {
    await act(async () => render(4));
    await click('采纳历史');
    await click('预览撤回');
    await click('确认撤回');
    const original = send.mock.lastCall![0];
    expect(original.action).toMatchObject({ operationId: expect.any(String), preview: false });
    await act(async () => render(5));
    await click('补查本次回执');
    expect(send.mock.calls.map(([command]) => command).filter(command =>
      command.action.kind === 'reverse' && !command.action.preview)).toEqual([
      original, { ...original, action: { ...original.action, receiptOnly: true } },
    ]);
    expect(host.textContent).toContain(notice);
    expect(host.textContent).not.toContain('确认撤回');
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals(); }
});


it('compares only the selected root value in this Shot and keeping it does not dispatch an edit', async () => {
  const shotId = crypto.randomUUID(), otherShot = crypto.randomUUID(), reviewId = crypto.randomUUID(), layerId = crypto.randomUUID();
  const session = { projectId: crypto.randomUUID(), sessionId: crypto.randomUUID(), instanceId: 3 };
  const sequenceId = crypto.randomUUID(), first = crypto.randomUUID(), repeat = crypto.randomUUID();
  const rootNavigation = { jump: vi.fn(), options: vi.fn(() => [first, repeat].map((occurrenceId, index) => ({
    sequenceId, label: '出镜 ' + (index + 1), takeId: null,
    clue: { occurrenceId, frame: 12 + index * 48, category: 'timing' as const, expectation: '关键帧', note: '当前剪辑' },
    entries: [
      { kind: 'plot' as const, label: '剧情段' },
      { kind: 'event' as const, label: '收腿', source: { kind: 'timeline-event' as const, id: layerId } },
      { kind: 'character' as const, label: '五湖' },
      { kind: 'frame' as const, label: 'F' + (12 + index * 48) },
    ],
  }))) };
  const choice = { candidateId: crypto.randomUUID(), candidateVersion: 1, selectionId: crypto.randomUUID() };
  const location = { shotId, layerId, timeMs: 500, track: 'layer:' + layerId + '/transform.x' };
  const otherRoot = { ...location, shotId: otherShot };
  const path = [{ field: 'value' }];
  const send = vi.fn(async ({ action, expectedRevision }: Command): Promise<DesktopAutomationResult> => {
    if (action.kind === 'list') return { ok: true, data: { reviews: [{ reviewId, shotIds: [shotId, otherShot], status: 'recorded' }] } };
    if (action.kind !== 'reverse' || !action.preview) throw new Error('Compare and keep must not edit');
    return { ok: true, data: {
      status: 'preview', revision: expectedRevision, reviewId, selection: action.selection,
      selections: [{ ...choice, label: '收腿', rootKeys: [location] }],
      wouldChange: false, conflicts: [path],
      keyConflicts: [
        { path, location: otherRoot, current: 999, previouslyAdopted: 888, proposed: 777 },
        { path, location, current: 0, previouslyAdopted: 40, proposed: 10 },
      ],
    } };
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: send } });
  const receiptChecks = createDirectorReceiptChecks(session.instanceId);
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = (revision: number) => root.render(createElement(DirectorSelectionHistory, { session, receiptChecks, revision, shotId, blocked: false, rootNavigation }));
  const click = async (label: string) => {
    await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === label)!.click());
  };
  const pick = async () => {
    await act(async () => {
      const select = host.querySelector('select')!;
      select.selectedIndex = 1;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };
  const comparison = () => host.querySelector('[aria-label="单帧冲突对照"]');
  try {
    await act(async () => render(4));
    await click('采纳历史');
    await click('预览撤回');
    expect(comparison()).toBeNull();
    await pick();
    expect(send.mock.lastCall?.[0].action).toMatchObject({ kind: 'reverse', preview: true, selection: choice });
    expect(comparison()?.textContent).toContain('500 ms');
    expect([...comparison()!.querySelectorAll('dd')].map(row => row.textContent)).toEqual(['0', '40', '10']);
    expect(host.textContent).not.toContain('确认撤回');
    const jump = [...host.querySelectorAll('button')].find(row => row.textContent === '在选中出镜暂停')!;
    expect(jump.disabled).toBe(true);
    await act(async () => {
      const select = host.querySelectorAll('select')[1]!;
      select.value = repeat;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(jump.disabled).toBe(false);
    await click('在选中出镜暂停');
    expect(rootNavigation.jump).toHaveBeenCalledExactlyOnceWith(location, expect.objectContaining({
      sequenceId, clue: expect.objectContaining({ occurrenceId: repeat, frame: 60 }),
    }), 4);
    for (const label of ['剧情 · 剧情段', '事件（同期上下文） · 收腿', '角色 · 五湖', '单帧 · F60']) await click(label);
    expect(rootNavigation.jump.mock.calls.slice(1).map(call => call[1].clue.occurrenceId)).toEqual(Array(4).fill(repeat));
    expect(rootNavigation.jump.mock.calls[2]?.[1].clue.source).toEqual({ kind: 'timeline-event', id: layerId });
    expect(host.textContent).toContain('原采纳出镜未记录');
    await click('保留当前值');
    expect(comparison()).toBeNull();
    expect(host.textContent).toContain('未写入');

    await click('预览撤回');
    await pick();
    expect(comparison()).not.toBeNull();
    expect([...host.querySelectorAll('button')].find(row => row.textContent === '在选中出镜暂停')!.disabled).toBe(true);
    await act(async () => render(5));
    expect(comparison()).toBeNull();
    expect(send.mock.calls.every(([command]) => command.action.kind === 'list' ||
      (command.action.kind === 'reverse' && command.action.preview))).toBe(true);
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals(); }
});

it('fetches historical optional omissions only for the exact reviewed Shot and drops a late detail after revision changes', async () => {
  const shotId = crypto.randomUUID(), sibling = crypto.randomUUID(), ordinary = crypto.randomUUID(), reviewId = crypto.randomUUID();
  const session = { projectId: crypto.randomUUID(), sessionId: crypto.randomUUID(), instanceId: 5 };
  const note = { kind: 'secondary-sound', shotId, startMs: 1200, endMs: 1300, label: '笑声', reason: '当时先保留必要原声',
    location: { sequenceId: crypto.randomUUID(), occurrenceId: crypto.randomUUID() } };
  let pending: ((result: DesktopAutomationResult) => void) | undefined;
  const send = vi.fn(async ({ action }: Command): Promise<DesktopAutomationResult> => {
    if (action.kind === 'list') return { ok: true, data: { reviews: [
      { status: 'recorded', reviewId, shotIds: [shotId, sibling], deferredShotIds: [shotId, sibling] },
      { status: 'recorded', reviewId: ordinary, shotIds: [shotId] },
    ] } };
    if (action.kind !== 'detail' || action.reviewId !== reviewId || action.receiptMode !== 'brief') throw new Error('Unexpected write');
    return new Promise(resolve => { pending = resolve; });
  });
  const reply: DesktopAutomationResult = { ok: true, data: { receiptMode: 'brief', summary: {
    reviewId, shotIds: [shotId, sibling], deferredRehearsalBeats: [note, { ...note, shotId: sibling, label: '邻镜记录' }],
  } } };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: send } });
  const receiptChecks = createDirectorReceiptChecks(session.instanceId);
  const host = document.createElement('div'), root = createRoot(host), locateDeferredBeat = vi.fn();
  const render = (revision: number) => act(async () => root.render(createElement(DirectorSelectionHistory, {
    session, receiptChecks, revision, shotId, blocked: false, locateDeferredBeat,
  })));
  const buttons = (label: string) => [...host.querySelectorAll('button')].filter(button => button.textContent === label);
  const click = (label: string) => act(async () => buttons(label)[0]!.click());
  try {
    await render(10);
    await click('采纳历史');
    expect(buttons('查看当时待补项')).toHaveLength(1);
    await click('查看当时待补项');
    await act(async () => pending!(reply));
    expect(host.textContent).toContain('当时先保留必要原声');
    expect(host.textContent).not.toContain('邻镜记录');
    await click('定位当前剪法的这次出镜');
    expect(locateDeferredBeat).toHaveBeenCalledExactlyOnceWith(note, 10);

    await click('查看当时待补项');
    await click('查看当时待补项');
    await render(11);
    await act(async () => pending!(reply));
    expect(buttons('定位当前剪法的这次出镜')).toHaveLength(0);
    expect(send.mock.calls.every(([command]) => ['list', 'detail'].includes(command.action.kind))).toBe(true);
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals(); }
});

it('distinguishes missing writes, omitted old actions and unreadable rows from an empty saved-history list', async () => {
  const shotId = IDS.shot, project = buildProject();
  editorProjectStore.open('/acts', project);
  const revision = editorProjectStore.getSnapshot()!.revision;
  const session = { projectId: project.id, sessionId: crypto.randomUUID(), instanceId: editorProjectStore.getProjectInstanceId()! };
  let recovered = false;
  const send = vi.fn(async ({ action }: Command): Promise<DesktopAutomationResult> => {
    if (action.kind === 'retry-saved') { expect(action.shotId).toBe(shotId); recovered = true; return { ok: true, data: {} }; }
    if (action.kind !== 'list') throw new Error('Unexpected edit');
    return { ok: true, data: { reviews: [{ status: 'unavailable', reviewId: crypto.randomUUID() }, {
      status: 'recorded', reviewId: crypto.randomUUID(), title: '仍可取回', shotIds: [shotId],
    }], historyIssues: [{ shotId, pending: recovered ? 0 : 1, omitted: 1 }] } };
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: send } });
  const host = document.createElement('div'), root = createRoot(host);
  const click = async (label: string) => act(async () => {
    [...host.querySelectorAll('button')].find(item => item.textContent === label)!.click();
  });
  try {
    await act(async () => root.render(createElement(DirectorSelectionHistory, { session, revision, shotId,
      receiptChecks: createDirectorReceiptChecks(session.instanceId), blocked: false })));
    await click('已存动作');
    expect(host.textContent).toContain('尚未写入');
    expect(host.textContent).toContain('不能补存');
    expect(host.textContent).toContain('无法读取');
    expect(host.textContent).toContain('仍可取回');
    expect(host.textContent).not.toContain('本页没有');
    expect(host.textContent).toContain('工程已保存');
    await act(async () => editorProjectStore.updateProject({
      ...project, name: '继续编辑还未保存',
    }, '继续编辑'));
    const dirtySnapshot = editorProjectStore.getSnapshot()!;
    expect(dirtySnapshot.dirty).toBe(true);
    await act(async () => root.render(createElement(DirectorSelectionHistory, { session, revision: dirtySnapshot.revision, shotId,
      receiptChecks: createDirectorReceiptChecks(session.instanceId), blocked: false })));
    expect(host.textContent).toContain('上次工程保存成功，当前有未保存修改');
    await click('重试补存动作');
    expect(host.textContent).not.toContain('尚未写入');
    expect(host.textContent).toContain('无法读取');
    expect(editorProjectStore.getSnapshot()).toBe(dirtySnapshot);
    expect(editorProjectStore.getSnapshot()!.dirty).toBe(true);
  } finally { await act(async () => root.unmount()); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});

it('compares the selected sound-only restoration without undoing later motion, then restores in one Undo', async () => {
  const { ProjectSchema } = await import('../../src/domain');
  const { SavedPerformanceComparison } = await import('../../src/renderer/shell/SavedPerformanceComparison');
  const { reverseDirectorReview } = await import('../../src/renderer/shell/desktopAutomationDirector');
  const base = buildProject(), assetId = crypto.randomUUID(), clipId = crypto.randomUUID();
  const before = ProjectSchema.parse({ ...base, assets: [...base.assets, {
    id: assetId, kind: 'audio', name: '门响', relativePath: 'assets/door.wav', mimeType: 'audio/wav', durationMs: 1000,
  }], shots: [{ ...base.shots[0]!, audioClips: [{ id: clipId, name: '门响', role: 'sfx', assetId, startMs: 100, endMs: 800, offsetMs: 0, volume: 0.8 }] }] });
  const adopted = structuredClone(before);
  adopted.shots[0]!.audioClips[0]!.volume = 0.5;
  adopted.shots[0]!.layers[0]!.x += 15;
  const receipt = { ...prepareDirectorReview(before, adopted, [IDS.shot], '门响和动作'), savedPerformance: {
    savedAt: 1000, layerId: adopted.shots[0]!.layers[0]!.id, kind: 'motion' as const, timeMs: 250,
  } };
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(adopted)));
  reopened.shots[0]!.layers[0]!.x += 22;
  editorProjectStore.open('/sound', reopened);
  const revision = editorProjectStore.getSnapshot()!.revision;
  const instanceId = editorProjectStore.getProjectInstanceId()!;
  const group = { shotId: IDS.shot, kind: 'sound' as const };
  const host = document.createElement('div'), root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(async () => root.render(createElement(SavedPerformanceComparison, { instanceId, shotId: IDS.shot, revision, reviewId: receipt.id,
      receipt, pending: false, action: { kind: 'reverse', reviewId: receipt.id, preview: true, groups: [group] },
      onConfirm: () => editorProjectStore.editProject(project => reverseDirectorReview(project, receipt, [group]).project, '声音恢复') })));
    const preview = scenePreviewStore.getSnapshot()?.previewProject;
    expect(preview?.shots[0]!.audioClips[0]!.volume).toBe(0.8);
    expect(preview?.shots[0]!.layers).toEqual(reopened.shots[0]!.layers);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(reopened);
    await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === '取回旧声音')!.click());
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips[0]!.volume).toBe(0.8);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(reopened);
  } finally { await act(async () => root.unmount()); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});

it('uses the explicit story target for the consolidated review and retained draft scope', async () => {
  const draftId = crypto.randomUUID(), otherDraftId = crypto.randomUUID(), operationId = crypto.randomUUID(), generation = crypto.randomUUID();
  const session = { projectId: crypto.randomUUID(), sessionId: crypto.randomUUID(), instanceId: 2 };
  const target = { kind: 'dialogue' as const, eventId: crypto.randomUUID(), content: '第二次剧情', shotId: IDS.shot, shotName: '事件镜头',
    sequenceId: crypto.randomUUID(), occurrenceId: crypto.randomUUID(), takeId: crypto.randomUUID(), takeName: '正式版本',
    sourceTimeMs: 250, outputTimeMs: 1250, available: true };
  const send = vi.fn(async ({ action }: Command): Promise<DesktopAutomationResult> => {
    expect(action.kind).toBe('story-context');
    if (action.kind !== 'story-context') throw Error('unexpected action');
    expect(action.target).toEqual(target);
    return { ok: true, data: { projectSave: { revision: 5, dirty: true, status: 'unsaved' }, production: { total: 1, operations: [
      { ok: true, data: { operationId, generation, status: 'unknown', steps: [{ id: 'motion', status: 'running' }, { id: 'sound', status: 'blocked', dependency: 'motion' }],
        recoveryTarget: { nextStep: 'Use production.reconcile' }, nextAction: { name: 'production.status', operationId, generation } } },
    ] }, reviews: { reviews: [{
      status: 'recorded', reviewId: crypto.randomUUID(), title: '正确采纳', storyScope: 'same-appearance', shotIds: [IDS.shot],
    }] }, drafts: { total: 2, offset: 0, unreadableCount: 0, summaries: [
      { id: draftId, label: '同次留档', storyScope: 'same-appearance-and-take' },
      { id: otherDraftId, label: '另一出镜', storyScope: 'other-appearance' },
    ] } } };
  });
  const resume = vi.fn(), host = document.createElement('div'), root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: send } });
  try {
    await act(async () => root.render(createElement(DirectorSelectionHistory, { session, revision: 5, shotId: IDS.shot,
      storyTarget: target, onResumeStoryDraft: resume, receiptChecks: createDirectorReceiptChecks(session.instanceId), blocked: false })));
    expect(host.textContent).toContain('正确采纳');
    expect(host.textContent).toContain('同次出镜同版本');
    expect(host.textContent).toContain('出镜 1250 ms');
    expect(host.textContent).toContain('有未保存修改');
    expect(host.textContent).toContain('未知，勿重放');
    expect(host.textContent).toContain('sound：阻塞（前置 motion）');
    await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === '读取原操作状态')!.click());
    expect(send.mock.calls.at(-1)?.[0].action).toMatchObject({ kind: 'story-context', productionOperationId: operationId, productionGeneration: generation });
    const { DesktopRehearsalWorkbenchCommandSchema } = await import('../../src/shared/desktop-automation-api');
    expect(DesktopRehearsalWorkbenchCommandSchema.safeParse({ name: 'director.review', session, expectedRevision: 5,
      action: { kind: 'story-context', target, productionOperationId: operationId, productionGeneration: generation } }).success).toBe(true);
    const buttons = [...host.querySelectorAll('button')].filter(button => button.textContent === '打开原留档');
    expect(buttons[1]!.disabled).toBe(true);
    await act(async () => buttons[0]!.click());
    expect(resume).toHaveBeenCalledWith(draftId);
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals(); }
});
