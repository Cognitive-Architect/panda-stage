// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { PerformanceNotesDialog } from '../../src/renderer/shell/PerformanceNotesDialog';
import { WorkbenchPerformanceCommandSchema, type DesktopSeriesCommand } from '../../src/shared/desktop-automation-series-api';
import { graphicFaceProject, FACE_GRAPHIC_ID } from '../helpers/graphicFaceProject';
import { IDS } from './domain/testProject';

it('keeps a legacy receipt and records a replacement Action separately at the same occurrence and range', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = graphicFaceProject();
  const actor = project.characters[0]!;
  const action = { id: 'action-a', name: 'A', animationId: FACE_GRAPHIC_ID,
    placement: { offsetX: 0, offsetY: 0, scale: 1 } };
  const selection = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: 'same-event', startMs: 0, endMs: 500 };
  const legacy = { kind: 'character-action', id: 'same-event:0:500', episodeId: 'e1', resourceId: 'action-a', selection,
    approvalHistory: [{ director: 'Director', note: '保留 A 的场记', scope: { kind: 'series' }, outcome: 'source-replaced' }],
    scopedApprovals: ['e2', 'e3'].map(episodeId => ({ director: 'Director', note: '私有旧批注', scope: { kind: 'work-motion', episodeId },
      performance: { ...selection, usage: 'example', conditions: '保密', reasonAuthor: 'Director' } })) };
  const calls = vi.fn(async ({ command }: { command: DesktopSeriesCommand }) => {
    if (command.action === 'performance-context') {
      return { ok: true, data: { links: [{ seriesId: 'series', episodeId: 'e1', label: 'E1', handoffRecipients: [
        { episodeId: 'e2', label: '开场 · 制作顺序 2' }, { episodeId: 'e3', label: '开场 · 制作顺序 3' }],
        habitRecipients: [{ episodeId: 'e2', projectId:'project-2', label: '开场 · 制作顺序 2' },
          { episodeId: 'e3', projectId:'project-3', label: '开场 · 制作顺序 3' }] }] } };
    }
    WorkbenchPerformanceCommandSchema.parse(command);
    if (command.action === 'query') return { ok: true, data: {
      resources: command.resourceRecordId === legacy.id ? [legacy] : [], recommendations: [], counterexamples: [], excludedRecommendations: [],
      retainedMethods: command.resourceRecordId ? [{ resourceRecordId: 'retained', sourceEpisodeId: 'e1',
        scope: { kind: 'series' }, sourceEvidence: 'verified',
        text: command.resourceRecordId === legacy.id ? '同一次结果的正式说明' : '前一次结果的正式说明' }] : [],
    } };
    if (command.action === 'prepare-performance-handoff') return { ok: true, data: { packet: { version: 1, recipientRef: 'a'.repeat(64) } } };
    if (command.action === 'review-performance') return { ok: true, data: {
      definitionHash: 'd'.repeat(64), performanceHash: 'e'.repeat(64), sceneContextHash: 'f'.repeat(64),
    } };
    return { ok: true, data: {} };
  });
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: calls } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const render = async (actionId: string, revision: number) => {
    const source = { ...project,
      characters: [{ ...actor, actions: [action, { ...action, id: 'action-b', name: 'B' }] }, ...project.characters.slice(1)],
      shots: project.shots.map(shot => ({ ...shot, timelineEvents: [{ type: 'character-action' as const,
        actionId, id: selection.eventId, layerId: selection.layerId, startMs: selection.startMs, endMs: selection.endMs }] })),
    };
    await act(async () => root.render(createElement(PerformanceNotesDialog, {
      snapshot: { project: source, projectRoot: '/saved.pandastage', dirty: false, revision },
      shotId: IDS.shot, openInstanceId: 1, onClose: vi.fn(),
    })));
  };
  try {
    await render('action-a', 1);
    await act(async () => {
      const actionLabel = [...host.querySelectorAll('label')].find(label =>
        [...label.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent?.trim() === '动作'));
      const select = actionLabel?.querySelector('select');
      expect(select).toBeDefined();
      if (!select) throw new Error('找不到动作选择器');
      select.value = selection.eventId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(host.textContent).toContain('保留 A 的场记');
    expect(host.textContent).toContain('同一次结果的正式说明');
    expect(host.textContent).not.toContain('前一次结果的正式说明');
    const handoffScope = [...host.querySelectorAll('label')].find(label => label.firstChild?.textContent === '交接范围')!.querySelector('select')!;
    expect([...handoffScope.options].map(option => [option.value, option.textContent])).toEqual([
      ['', '系列已认可范围'], ['e2', '仅作品 开场 · 制作顺序 2 的已认可动作'], ['e3', '仅作品 开场 · 制作顺序 3 的已认可动作'],
    ]);
    await act(async () => { handoffScope.value = 'e2'; handoffScope.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === '整理选中片段的交接清单')!.click());
    expect(calls.mock.calls.map(([request]) => request.command)).toContainEqual(expect.objectContaining({
      action: 'prepare-performance-handoff', episodeId: 'e1', recipientEpisodeId: 'e2', resourceRecordIds: [legacy.id],
    }));
    await act(async () => { handoffScope.value = 'e3'; handoffScope.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === '整理选中片段的交接清单')!.click());
    expect(calls.mock.calls.map(([request]) => request.command)).toContainEqual(expect.objectContaining({
      action: 'prepare-performance-handoff', episodeId: 'e1', recipientEpisodeId: 'e3', resourceRecordIds: [legacy.id],
    }));
    for (const [number, episodeId] of [[3, 'e3'], [2, 'e2']] as const) {
      const revoke = [...host.querySelectorAll('button')].find(button => button.textContent === '撤认 · 仅借动作 · 开场 · 制作顺序 ' + number + ' · 可复用');
      expect(revoke).toBeDefined();
      await act(async () => revoke!.click());
      expect(calls.mock.calls.map(([request]) => request.command).at(-1)).toBeDefined();
      expect(calls.mock.calls.map(([request]) => request.command).filter(command => command.action === 'withdraw-approval').at(-1))
        .toMatchObject({ resourceRecordId: legacy.id, approvalScope: { kind: 'work-motion', episodeId } });
    }
    await render('action-b', 2);
    expect(host.textContent).not.toContain('保留 A 的场记');
    await act(async () => {
      const input = [...host.querySelectorAll('label')].find(item => item.textContent === '记录人')!.querySelector('input')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'Director');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const button = [...host.querySelectorAll('button')].find(item => item.textContent === '记录本镜选用')!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    const saved = calls.mock.calls.map(([request]) => request.command).find(command => command.action === 'save-resource');
    expect(saved).toMatchObject({ action: 'save-resource', resource: {
      id: expect.stringMatching(/^performance:[a-f0-9]{64}$/u), episodeId: 'e1', resourceId: 'action-b', selection,
    } });
    expect(calls.mock.calls.map(([request]) => request.command)).toContainEqual(expect.objectContaining({
      action: 'record-resource-use', resourceRecordId: saved?.resource.id,
    }));
    const setText = async (name: string, value: string) => act(async () => {
      const input = [...host.querySelectorAll('label')].find(label => label.textContent?.trim() === name)!.querySelector('input')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const select = async (name: string, value: string) => act(async () => {
      const input = [...host.querySelectorAll('label')].find(label => label.firstChild?.textContent?.trim() === name)!.querySelector('select')!;
      input.value = value;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const share = () => [...host.querySelectorAll('label')].find(label => label.textContent?.includes('同时允许在该范围'))
      ?.querySelector<HTMLInputElement>('input');
    const press = async (name: string) => act(async () => {
      const button = [...host.querySelectorAll('button')].find(item => item.textContent === name)!;
      expect(button.disabled).toBe(false);
      button.click();
    });
    await setText('理由', '保留选择理由');
    await setText('适用条件', '本场有效');
    await press('确认评审此已保存片段');
    await select('范围', 'work');
    await act(async () => share()?.click());
    expect(share()?.checked).toBe(true);
    await select('范围', 'style');
    expect(share()).toBeUndefined();
    await select('范围', 'series');
    expect(share()?.checked).toBe(false);
    await act(async () => share()?.click());
    await select('用途', 'counterexample');
    expect(share()?.checked).toBe(false);
    const permission = (text:string) => [...host.querySelectorAll('label')].find(label=>label.textContent?.includes(text))?.querySelector<HTMLInputElement>('input');
    const retain=permission('缺源时仍可查这条反例理由');
    const borrow=permission('可为明确新用途只借本段动作');
    expect(retain?.checked).toBe(false); expect(borrow?.checked).toBe(false);
    await act(async()=>{retain?.click();borrow?.click();share()?.click();});
    await select('用途', 'example');
    expect(share()?.checked).toBe(false);
    expect(permission('缺源时仍可查这条反例理由')).toBeUndefined();
    expect(permission('可为明确新用途只借本段动作')).toBeUndefined();
    await setText('剧情用途（选填）', '开门表演');
    await press('认可本段');
    const approved = calls.mock.calls.map(([request]) => request.command).find(command => command.action === 'approve-resource');
    expect(approved).toMatchObject({ approval: { scope: { kind: 'series' },
      performance: { purpose: '开门表演', conditions: '本场有效' } } });
    expect(approved).not.toHaveProperty('expectedSceneContextHash');
    await select('范围', 'work-motion');
    const recipient = [...host.querySelectorAll('label')].find(label => label.firstChild?.textContent === '接收作品')!.querySelector('select')!;
    expect([...recipient.options].map(option => [option.value, option.textContent])).toEqual([
      ['', '选择接收作品'], ['e2', '开场 · 制作顺序 2'], ['e3', '开场 · 制作顺序 3'],
    ]);
    await select('接收作品', 'e3');
    expect(share()).toBeUndefined();
    expect(permission('例片失效时仍可在所选范围阅读这条理由')).toBeUndefined();
    await press('认可本段');
    const directed = calls.mock.calls.map(([request]) => request.command).filter(command => command.action === 'approve-resource').at(-1);
    expect(directed).toMatchObject({ approval: { scope: { kind: 'work-motion', episodeId: 'e3' } } });
    expect(directed).not.toHaveProperty('expectedSceneContextHash');
    await select('范围', 'habit');
    await select('适用范围', 'genre');
    await setText('习惯键（试演和开镜查询用同一键）', '共同节奏');
    await setText('题材名称', '喜剧');
    await setText('故事时间起（含）', '0');
    await setText('故事时间止（不含）', '100');
    const classifiedChecks = () => [...host.querySelectorAll('fieldset label')].filter(label => label.textContent?.includes('开场'));
    const approvalButton = () => [...host.querySelectorAll('button')].find(item => item.textContent === '认可本段')!;
    expect(classifiedChecks().map(label => label.textContent?.trim())).toEqual(['开场 · 制作顺序 2', '开场 · 制作顺序 3']);
    expect(classifiedChecks().every(label => !label.querySelector('input')!.checked)).toBe(true);
    expect(approvalButton().disabled).toBe(true);
    await act(async () => classifiedChecks()[1]!.querySelector('input')!.click());
    await press('认可本段');
    const classified = calls.mock.calls.map(([request]) => request.command).filter(command => command.action === 'approve-resource').at(-1);
    expect(classified).toMatchObject({ approval: { scope: { kind: 'habit', target: {
      kind: 'genre', label: '喜剧', members: [{ episodeId: 'e3', projectId: 'project-3' }],
    } } } });
    expect(classified).not.toHaveProperty('expectedSceneContextHash');
    expect(classified).not.toHaveProperty('approval.retainMethodText');
    await select('适用范围', 'studio');
    await setText('工作室名称', '工作室');
    expect(approvalButton().disabled).toBe(true);
    await act(async () => classifiedChecks()[0]!.querySelector('input')!.click());
    await press('认可本段');
    expect(calls.mock.calls.map(([request]) => request.command).filter(command => command.action === 'approve-resource').at(-1))
      .toMatchObject({ approval: { scope: { kind: 'habit', target: {
        kind: 'studio', label: '工作室', members: [{ episodeId: 'e2', projectId: 'project-2' }],
      } } } });
    await render('action-a', 3);
    expect(classifiedChecks().every(label => !label.querySelector('input')!.checked)).toBe(true);
    expect(host.textContent).toContain('保留 A 的场记');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('never displays retained text from an older style reply or editor instance while the new request is pending or fails', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const project = graphicFaceProject();
  const result = (note?: string) => ({ ok: true, data: {
    resources: [], recommendations: [], counterexamples: [], excludedRecommendations: [],
    retainedMethods: note ? [{ resourceRecordId: 'original', sourceEpisodeId: 'e1',
      scope: { kind: 'style' }, text: note, sourceEvidence: 'withdrawn' }] : [],
  } });
  const deferred = () => {
    let finish!: (response: ReturnType<typeof result> | { ok: false; message: string }) => void;
    const response = new Promise<ReturnType<typeof result> | { ok: false; message: string }>(resolve => { finish = resolve; });
    return { response, finish };
  };
  const between = deferred(), final = deferred(), reopened = deferred();
  const calls = vi.fn(async ({ command, editor }: { command: DesktopSeriesCommand; editor: { openInstanceId: number } }) => {
    if (command.action === 'performance-context') return { ok: true, data: { links: [{ seriesId: 'series', episodeId: 'e1', label: 'E1' }] } };
    if (command.action === 'query') {
      if (editor.openInstanceId === 2) return reopened.response;
      switch (command.recommendationStyle) {
        case '旧风格': return result('旧风格私稿');
        case '过渡风格': return between.response;
        case '新风格': return final.response;
      }
      return result();
    }
    return { ok: true, data: {} };
  });
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: calls } });
  const render = async (openInstanceId: number) => act(async () => root.render(createElement(PerformanceNotesDialog, {
    snapshot: { project, projectRoot: '/saved.pandastage', dirty: false, revision: 1 },
    shotId: IDS.shot, openInstanceId, onClose: vi.fn(),
  })));
  const chooseStyle = async (style: string) => act(async () => {
    const input = [...host.querySelectorAll('label')].find(label => label.textContent?.includes('本集查找的风格'))!.querySelector('input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, style);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const shown = () => host.querySelector('[aria-label="已认可的文字手法"]')?.textContent;
  try {
    await render(1);
    await chooseStyle('旧风格');
    expect(shown()).toContain('旧风格私稿');
    await chooseStyle('过渡风格');
    expect(shown()).toBeUndefined();
    await chooseStyle('新风格');
    await act(async () => between.finish(result('过渡私稿不应显示')));
    expect(shown()).toBeUndefined();
    await act(async () => final.finish(result('新风格私稿')));
    expect(shown()).toContain('新风格私稿');
    await render(2);
    expect(shown()).toBeUndefined();
    await act(async () => reopened.finish({ ok: false, message: '此范围不可查' }));
    expect(shown()).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('loads the next retained-method page without showing stale page content in a new scope', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = graphicFaceProject();
  let release!: (result: unknown) => void;
  const pending = new Promise<unknown>(resolve => { release = resolve; });
  const row = (text: string) => ({ resourceRecordId: 'method', sourceEpisodeId: 'e1',
    scope: { kind: 'series' }, text, sourceEvidence: 'unavailable' });
  const response = (text: string, retainedNextOffset: number | null) => ({ ok: true, data: {
    resources: [], recommendations: [], counterexamples: [], excludedRecommendations: [],
    retainedMethods: [row(text)], retainedNextOffset,
  } });
  const bridge = vi.fn(async ({ command }: { command: DesktopSeriesCommand }) => {
    if (command.action === 'performance-context') {
      return { ok: true, data: { links: [{ seriesId: 'series', episodeId: 'e1', label: 'E1' }] } };
    }
    WorkbenchPerformanceCommandSchema.parse(command);
    if (command.action === 'query') {
      if (command.retainedOffset === 12) return response('尾页内容', 24);
      if (command.retainedOffset === 24) return pending;
      return response(command.recommendationStyle ? '新范围内容' : '首批内容', command.recommendationStyle ? null : 12);
    }
    return { ok: true, data: {} };
  });
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: bridge } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(PerformanceNotesDialog, {
      snapshot: { project, projectRoot: '/saved.pandastage', dirty: false, revision: 1 },
      shotId: IDS.shot, openInstanceId: 1, onClose: vi.fn(),
    })));
    const more = () => [...host.querySelectorAll('button')].find(row => row.textContent === '下一页说明');
    expect(host.textContent).toContain('首批内容');
    await act(async () => more()?.click());
    expect(host.textContent).toContain('尾页内容');
    expect(host.textContent).not.toContain('首批内容');
    await act(async () => more()?.click());
    const input = [...host.querySelectorAll('label')].find(row => row.textContent?.includes('本集查找的风格'))!.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '新风格');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.textContent).toContain('新范围内容');
    await act(async () => release(response('已过期内容', null)));
    expect(host.textContent).not.toContain('已过期内容');
    expect(host.textContent).not.toContain('尾页内容');
    expect(bridge.mock.calls.map(([request]) => request.command)).toContainEqual(expect.objectContaining({
      action: 'query', recommendationStyle: '新风格', retainedOffset: 0,
    }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('refreshes recommendations after an expired frame lookup and keeps the query and retained text', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = graphicFaceProject();
  const occurrence = { sourceEpisodeId: 'e1', resourceRecordId: 'door', shotId: IDS.shot, layerId: IDS.layerChar,
    eventId: 'open', startMs: 100, endMs: 300, token: 'a'.repeat(64) };
  let withdrawn = false;
  const invoke = async ({ command }: { command: DesktopSeriesCommand }) => {
    WorkbenchPerformanceCommandSchema.parse(command);
    if (command.action === 'performance-context') return { ok: true, data: { links: [{ seriesId: 'series', episodeId: 'e2', label: '第二集' }] } };
    if (command.action === 'query') return { ok: true, data: {
      resources: [], counterexamples: [], excludedRecommendations: [],
      recommendations: withdrawn ? [] : [{ resourceRecordId: 'door', approval: { note: '稳住上身', director: '导演' } }],
      retainedMethods: [{ resourceRecordId: 'other', sourceEpisodeId: 'e1', scope: { kind: 'series' },
        text: '可保留的文字', sourceEvidence: 'verified' }],
    } };
    if (command.action === 'search-performances') return { ok: true, data: { rows: withdrawn ? [] : [{
      sourceEpisodeId: 'e1', resourceRecordId: 'door', episodeLabel: '第一集', scope: 'series', status: 'verified',
      purpose: '开门表演', reason: '稳住上身', conditions: '日常戏',
      source: { actorName: '演员', layerName: '角色', shotName: '旧镜', actionName: '开门', identities: [],
        expressionEventCount: 0, startMs: 100, endMs: 300, context: { manualCameraAtStart: { zoom: 1 }, authoredAudio: [], occurrence } },
    }], nextOffset: null, sourceOffset: 0, nextSourceOffset: null } };
    if (command.action === 'observe-performance') return { ok: false, code: 'REVISION_CONFLICT', message: '认可已失效，请重新查找。' };
    return { ok: true, data: {} };
  };
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: invoke } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(PerformanceNotesDialog, {
      snapshot: { project, projectRoot: '/saved.pandastage', dirty: false, revision: 1 },
      shotId: IDS.shot, openInstanceId: 1, onClose: vi.fn(),
    })));
    expect(host.querySelector('[aria-label="可借演法"]')?.textContent).toContain('稳住上身');
    const input = host.querySelector<HTMLInputElement>('input[placeholder="如：五湖，见蛇"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '开门');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const click = (name: string) => act(async () => [...host.querySelectorAll('button')].find(item => item.textContent === name)!.click());
    await click('查找获准旧作');
    withdrawn = true;
    await click('回看这次出镜首帧');
    expect(host.textContent).toContain('认可已失效，请重新查找。');
    expect(host.textContent).not.toContain('稳住上身');
    expect(host.textContent).toContain('可保留的文字');
    expect(input.value).toBe('开门');
    await click('查找获准旧作');
    expect(host.textContent).toContain('没有找到可显示的记录');
    expect(host.textContent).not.toContain('稳住上身');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('passes explicit opening habit and story time through the formal workbench query, showing a local exception', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = graphicFaceProject();
  const bridge = vi.fn(async ({ command }: { command: DesktopSeriesCommand }) => {
    WorkbenchPerformanceCommandSchema.parse(command);
    if (command.action === 'performance-context') return { ok: true, data: { links: [{ seriesId: 'series', episodeId: 'e2', label: '第二集' }] } };
    if (command.action === 'query') return { ok: true, data: { resources: [], recommendations: [], counterexamples: [], excludedRecommendations: [],
      ...(command.habitKey && { habit: { key: command.habitKey, status: 'exception',
        candidates: [{ resourceRecordId: 'local', episodeId: 'e2', approval: { note: '拿蛋糕' } }],
        yielded: [{ reason: 'higher-scope', recommendation: { resourceRecordId: 'habit', episodeId: 'e1', approval: { note: '抱臂' } } }],
      } }) } };
    return { ok: true, data: {} };
  });
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: bridge } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(PerformanceNotesDialog, {
      snapshot: { project, projectRoot: '/saved.pandastage', dirty: false, revision: 1 },
      shotId: IDS.shot, openInstanceId: 1, onClose: vi.fn(),
    })));
    const area = host.querySelector('[aria-label="开镜习惯"]')!;
    const [key, time] = Array.from(area.querySelectorAll('input'));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(key, '休息手势');
      key!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(time, '25');
      time!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(bridge.mock.calls.map(([request]) => request.command)).toContainEqual(expect.objectContaining({
      action: 'query', episodeId: 'e2', openingShotId: IDS.shot, habitKey: '休息手势', storyTime: 25,
    }));
    expect(area.textContent).toContain('局部例外，保留原习惯');
    expect(area.textContent).toContain('拿蛋糕');
    expect(area.textContent).toContain('较低范围让位：抱臂');
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('uses the same guarded suggestion decision command for a held conjecture and a local approval in the workbench', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = graphicFaceProject();
  const examples = ['one','two'].map(id => ({ resourceRecordId: id, episodeId: id, shotId: IDS.shot,
    reason: '原始理由 ' + id, reasonAuthor: '原导演' }));
  const reviewToken = 'a'.repeat(64), dispositionHash = 'b'.repeat(64);
  let disposition: import('../../src/shared/desktop-automation-series-api').SeriesStyleDecisionView | undefined;
  let historicalOnly = false;
  const bridge = vi.fn(async ({ command }: { command: DesktopSeriesCommand }) => {
    WorkbenchPerformanceCommandSchema.parse(command);
    if (command.action === 'performance-context') return { ok: true, data: { links: [{ seriesId: 'series', episodeId: 'current', label: '本集' }] } };
    if (command.action === 'decide-style-suggestion') {
      disposition = { key: 'c'.repeat(64), reviewToken, episodeId: 'current', style: '慢揭晓', purpose: '揭晓',
        conditions: '普通戏', state: command.decision === 'hold' ? 'held' : 'local-approved',
        director: command.director, method: command.method, hadHabit: command.decision !== 'hold', examples: examples.map(row => ({ ...row, evidenceStatus: 'verified' })),
        counterexamples: [], constraints: [], witnesses: [] };
      return { ok: true, data: { status: disposition.state } };
    }
    if (command.action === 'query') return { ok: true, data: { resources: [], recommendations: [], counterexamples: [], excludedRecommendations: [],
      styleSuggestions: command.recommendationStyle && !historicalOnly ? [{ status: 'pending-review', reviewToken, style: '慢揭晓',
        purpose: '揭晓', conditions: '普通戏', examples, counterexamples: [], constraints: [], ...(disposition && { disposition, dispositionHash }) }] : [],
      styleDecisions: disposition ? [{ ...disposition, dispositionHash, ...(historicalOnly && { examples: [
        { evidenceStatus: 'withdrawn' }, { evidenceStatus: 'excluded', reason: '已许可留存的手法文字' },
      ] }) }] : [],
    } };
    return { ok: true, data: {} };
  });
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: bridge } });
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const input = (parent: ParentNode, label: string) => {
    const node = [...parent.querySelectorAll('label')].find(row =>
      row.firstChild?.textContent === label)?.querySelector<HTMLInputElement>('input');
    if (!node) throw new Error(`Missing input: ${label}`);
    return node;
  };
  const fill = (parent: ParentNode, label: string, value: string) => act(async () => {
    const node = input(parent, label);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const click = (parent: ParentNode, label: string) => act(async () =>
    [...parent.querySelectorAll('button')].find(element => element.textContent === label)!.click());
  try {
    await act(async () => root.render(createElement(PerformanceNotesDialog, {
      snapshot: { project, projectRoot: '/saved.pandastage', dirty: false, revision: 1 },
      shotId: IDS.shot, openInstanceId: 1, onClose: vi.fn(),
    })));
    await fill(host, '本集查找的风格（选填）', '慢揭晓');
    let area = host.querySelector('[aria-label="待确认的风格建议"]')!;
    await fill(area, '确认人', '现在导演');
    await fill(area, '手法 / 猜想', '等半拍');
    await click(area, '保留猜想（不生效）');
    expect(bridge.mock.calls.map(([row]) => row.command)).toContainEqual(expect.objectContaining({
      action: 'decide-style-suggestion', decision: 'hold', reviewToken, director: '现在导演', method: '等半拍',
    }));
    expect(host.textContent).toContain('猜想（不生效）');
    area = host.querySelector('[aria-label="待确认的风格建议"]')!;
    const select = [...area.querySelectorAll('label')].find(row => row.firstChild?.textContent === '代表例片')!.querySelector('select')!;
    await act(async () => { select.value = 'one'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    await fill(area, '习惯键', '揭晓停顿');
    await fill(area, '故事时间起', '0');
    await fill(area, '故事时间止（不含）', '100');
    await click(area, '认可此局部范围');
    expect(bridge.mock.calls.map(([row]) => row.command)).toContainEqual(expect.objectContaining({
      action: 'decide-style-suggestion', decision: 'local-approve', reviewToken, expectedDispositionHash: dispositionHash,
      representativeResourceId: 'one', habitScope: { kind: 'habit', key: '揭晓停顿', story: { start: 0, end: 100 },
        target: { kind: 'work', episodeId: 'current' } },
    }));
    expect(host.textContent).toContain('局部认可');
    historicalOnly = true;
    await fill(host, '本集查找的风格（选填）', '');
    await fill(host, '本集查找的风格（选填）', '慢揭晓');
    const history = host.querySelector('[aria-label="已保存的风格决定"]')!;
    expect(history.textContent).toContain('已撤认');
    expect(history.textContent).toContain('本次不适用／停荐');
    expect(history.textContent).toContain('已许可留存的手法文字');
    expect(history.textContent).not.toContain('原始理由 one');
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('proposes finalized-shot retention only after explicit closeout check and keeps the decision separate from performance approval', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const seed = graphicFaceProject();
  const project = { ...seed, shotFinals: [{ shotId: IDS.shot, shot: 'a'.repeat(64), assets: 'b'.repeat(64), cast: 'c'.repeat(64), dialogue: 'd'.repeat(64), scene: 'e'.repeat(64) }] };
  let kept = false, dismissed = false;
  const calls = vi.fn(async ({ command }: { command: DesktopSeriesCommand }) => {
    WorkbenchPerformanceCommandSchema.parse(command);
    if (command.action === 'performance-context') return { ok: true, data: { links: [{ seriesId: 'series', episodeId: 'e1', label: 'E1' }] } };
    if (command.action === 'query') return { ok: true, data: { resources: [], recommendations: [], counterexamples: [], excludedRecommendations: [] } };
    if (command.action === 'suggest-closeout') return { ok: true, data: { suggestions: kept ? [] : [{ shotId: IDS.shot, token: 'f'.repeat(64), name: '本次定稿' }], retained: kept ? 1 : 0, dismissed: 0, otherVersion: 0, omitted: 0,
      componentScan: 'partial', componentSuggestions: dismissed ? [] : [{ shotId: IDS.shot, token: 'e'.repeat(64), name: '街声', kind: 'audio', timeMs: 100 }],
      componentRetained: 0, componentDismissed: dismissed ? 1 : 0, componentOtherVersion: 0, componentOmitted: 0 } };
    if (command.action === 'decide-closeout') { if (command.token === 'e'.repeat(64)) { dismissed = true; return { ok: true, data: { status: 'dismissed' } }; } kept = true; return { ok: true, data: { status: 'retained' } }; }
    return { ok: true, data: {} };
  });
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: calls } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(PerformanceNotesDialog, { snapshot: { project, projectRoot: '/saved.pandastage', dirty: false, revision: 1 }, shotId: IDS.shot, openInstanceId: 1, onClose: vi.fn() })));
    const section = [...host.querySelectorAll('details')].find(node => node.querySelector('summary')?.textContent === '收工建议（当前已定稿镜头）')!;
    expect(section).toBeDefined();
    expect(calls.mock.calls.some(([args]) => args.command.action === 'suggest-closeout')).toBe(false);
    await act(async () => [...section.querySelectorAll('button')].find(button => button.textContent === '检查收工建议')!.click());
    expect(section.textContent).toContain('本次定稿');
    expect(calls.mock.calls.some(([args]) => args.command.action === 'decide-closeout')).toBe(false);
    const input = section.querySelector('input')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '导演'); input.dispatchEvent(new Event('input', { bubbles: true })); });
    await act(async () => [...section.querySelectorAll('button')].find(button => button.textContent === '留存此镜头候选')!.click());
    expect(calls.mock.calls.map(([args]) => args.command)).toContainEqual(expect.objectContaining({ action: 'decide-closeout', episodeId: 'e1', shotId: IDS.shot, token: 'f'.repeat(64), decision: 'keep', recordedBy: '导演' }));
    expect(section.textContent).toContain('待选素材记录');
    expect(section.textContent).not.toContain('本次定稿');
    expect(section.textContent).toContain('街声');
    expect(section.textContent).toContain('不代表其他素材未登场');
    await act(async () => [...section.querySelectorAll('button')].find(button => button.textContent === '不留存')!.click());
    expect(calls.mock.calls.map(([args]) => args.command)).toContainEqual(expect.objectContaining({ action: 'decide-closeout', token: 'e'.repeat(64), decision: 'dismiss' }));
    expect(section.textContent).not.toContain('街声');
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('changes recommendation intent through the existing query and keeps an unavailable exact echo without a substitute', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const seed = graphicFaceProject();
  const target = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: 'cost-event', startMs: 0, endMs: 500 };
  const actor = seed.characters[0]!;
  const action = { id: 'cost-action', name: 'A', animationId: FACE_GRAPHIC_ID, placement: { offsetX: 0, offsetY: 0, scale: 1 } };
  const project = { ...seed, characters: [{ ...actor, actions: [action] }, ...seed.characters.slice(1)],
    shots: seed.shots.map(shot => ({ ...shot, timelineEvents: [{ ...target, type: 'character-action' as const, id: target.eventId, actionId: action.id }] })) };
  const ref = { resourceRecordId: 'signature', version: 'e'.repeat(64) };
  const row = { ...{ resourceRecordId: ref.resourceRecordId }, echoRef: ref, cost: 'unmeasured',
    sourceDetails: { episodeLabel: '第一集', shotName: '门口', layerName: '演员', actionName: '招牌动作' },
    approval: { note: '导演认可', director: '导演', performance: { startMs: 100, endMs: 300, conditions: '进门' } },
    usageEvidence: { scope: 'action-resource', status: 'recorded-checked', verifiedCount: 2 },
    adjustmentCost: { elapsed: 'unknown', observed: { status: 'measured', sampleCount: 2, changedDuration: 1,
      changedPlayback: 0, borrowEvidenceUnknown: 2 }, estimate: { status: 'estimated', stepCount: 3,
      steps: [{ kind: 'review-conditions' }, { kind: 'fit-duration', differenceMs: 50 }, { kind: 'rehearse' }] } } };
  const calls = vi.fn(async ({ command }: { command: DesktopSeriesCommand }) => {
    if (command.action === 'performance-context') return { ok: true, data: { links: [{ seriesId: 'series', episodeId: 'e1', label: 'E1' }] } };
    WorkbenchPerformanceCommandSchema.parse(command);
    if (command.action === 'query') return { ok: true, data: { resources: [], counterexamples: [], excludedRecommendations: [],
      ...(command.recommendationIntent === 'intentional-echo' ? { recommendations: [], recommendationEchoStatus: 'unavailable' } : { recommendations: [row] }) } };
    return { ok: true, data: {} };
  });
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: calls } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(PerformanceNotesDialog, {
      snapshot: { project, projectRoot: '/saved.pandastage', dirty: false, revision: 1 }, shotId: IDS.shot, openInstanceId: 1, onClose: vi.fn(),
    })));
    await act(async () => {
      const label = [...host.querySelectorAll('label')].find(row =>
        [...row.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent?.trim() === '动作'))!;
      const input = label.querySelector('select')!;
      input.value = target.eventId;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(calls.mock.calls.map(([request]) => request.command)).toContainEqual(expect.objectContaining({
      action: 'query', recommendationTarget: target,
    }));
    const mode = host.querySelector<HTMLSelectElement>('section[aria-label="推荐意图"] select')!;
    expect(mode.value).toBe('balanced');
    await act(async () => { mode.value = 'stable'; mode.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(calls.mock.calls.map(([request]) => request.command)).toContainEqual(expect.objectContaining({ action: 'query', recommendationIntent: 'stable' }));
    await act(async () => { mode.value = 'least-adjustment'; mode.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(calls.mock.calls.map(([request]) => request.command)).toContainEqual(expect.objectContaining({ action: 'query', recommendationIntent: 'least-adjustment' }));
    expect(host.textContent).toContain('第一集 · 门口 · 演员 · 招牌动作 · 100–300 ms');
    expect(host.textContent).toContain('已核对动作使用 2 次');
    expect(host.textContent).not.toContain('制作成本未测');
    expect(host.textContent).toContain('估计需核对 3 类步骤');
    expect(host.textContent).toContain('目标区间相差 50 ms');
    expect(host.textContent).toContain('时长不同 1 次');
    expect(host.textContent).toContain('实际制作耗时未知');
    await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === '指定刻意呼应')!.click());
    expect(calls.mock.calls.map(([request]) => request.command)).toContainEqual(expect.objectContaining({
      action: 'query', recommendationIntent: 'intentional-echo', recommendationEcho: ref,
    }));
    expect(host.textContent).toContain('未替换为其他演法');
    expect(host.textContent).not.toContain('招牌动作');
    await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === '解除指定呼应')!.click());
    expect(host.textContent).toContain('招牌动作');
    expect(calls.mock.calls.every(([request]) => ['performance-context', 'query'].includes(request.command.action))).toBe(true);
    const setPreference = (value: string) => act(async () => {
      const input = host.querySelector<HTMLSelectElement>('[aria-label="本集复用偏好 · 招牌动作"]')!;
      input.value = value;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const before = calls.mock.calls.length;
    await setPreference('skip');
    expect(host.textContent).not.toContain('招牌动作');
    expect(calls).toHaveBeenCalledTimes(before);
    await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === '恢复本次略过')!.click());
    expect(host.textContent).toContain('招牌动作');
    await setPreference('signature');
    expect(calls.mock.calls.map(([request]) => request.command)).toContainEqual({
      name: 'series.continuity', seriesId: 'series', action: 'set-repetition',
      episodeId: 'e1', reference: ref, preference: 'signature',
    });
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});

it('links each freshly saved work from the director dialog, then refreshes the registered scope', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const projectA = graphicFaceProject();
  const projectB = { ...graphicFaceProject(), id: crypto.randomUUID(), name: '第二部作品' };
  const projectRootA = '/first.pandastage', projectRootB = '/second.pandastage';
  type Linked = Extract<DesktopSeriesCommand, { action: 'link-episode' }>;
  const linked: Linked[] = [];
  const bridge = vi.fn(async ({ command, editor }: {
    command: DesktopSeriesCommand; editor: import('../../src/shared/desktop-automation-series-api').WorkbenchPerformanceScope
  }) => {
    WorkbenchPerformanceCommandSchema.parse(command);
    if (command.action === 'link-episode') {
      expect(command.episode.projectId).toBe(editor.projectId);
      expect(command.episode.projectRoot).toBe(editor.projectRoot);
      linked.push(command);
      return { ok: true, data: { episodeId: command.episode.episodeId, projectId: editor.projectId } };
    }
    if (command.action === 'performance-context') return { ok: true, data: {
      links: linked.filter(row => row.episode.projectId === command.projectId).map(row => ({
        seriesId: row.seriesId, episodeId: row.episode.episodeId, label: row.episode.label,
        handoffRecipients: linked.filter(other => other !== row).map(other => ({ episodeId: other.episode.episodeId, label: other.episode.label })),
      })),
      seriesChoices: linked.length ? [{ seriesId: linked[0]!.seriesId, nextProductionOrder: 2 }] : [],
    } };
    if (command.action === 'query') return { ok: true, data: { resources: [], recommendations: [], counterexamples: [], excludedRecommendations: [] } };
    return { ok: true, data: {} };
  });
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: bridge } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const render = async (project: typeof projectA, projectRoot: string, openInstanceId: number, dirty = false) =>
    act(async () => root.render(createElement(PerformanceNotesDialog, { key: openInstanceId, snapshot: { project, projectRoot, dirty, revision: 1 },
      shotId: IDS.shot, openInstanceId, onClose: vi.fn() })));
  const fill = (label: string, value: string) => act(async () => {
    const field = [...host.querySelectorAll('label')].find(row => row.firstChild?.textContent === label)?.querySelector('input');
    expect(field).toBeDefined();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field!.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const link = () => [...host.querySelectorAll('button')].find(button => button.textContent === '关联当前已保存作品')!;
  try {
    await render(projectA, projectRootA, 1, true);
    expect(link().disabled).toBe(true);
    await render(projectA, projectRootA, 1);
    await fill('系列', '跨作交接');
    await fill('制作顺序', '1');
    await fill('故事时间起', '0');
    await fill('故事时间止（不含）', '100');
    expect(link().disabled).toBe(false);
    await act(async () => link().click());
    expect(linked).toHaveLength(1);
    expect(linked[0]).toMatchObject({ seriesId: '跨作交接', episode: { projectId: projectA.id, projectRoot: projectRootA, productionOrder: 1, story: { start: 0, end: 100 } } });
    expect(link()).toBeUndefined();
    await render(projectB, projectRootB, 2);
    await fill('系列', '跨作交接');
    await fill('制作顺序', '2');
    await fill('故事时间起', '100');
    await fill('故事时间止（不含）', '50');
    expect(link().disabled).toBe(true);
    expect(host.querySelector('input[aria-invalid=true]')).not.toBeNull();
    expect(host.textContent).toContain('结束时间须晚于开始时间');
    await fill('故事时间止（不含）', '200');
    expect(host.querySelector('input[aria-invalid=true]')).toBeNull();
    expect(host.textContent).not.toContain('结束时间须晚于开始时间');
    await act(async () => link().click());
    expect(linked).toHaveLength(2);
    expect(linked[1]).toMatchObject({ seriesId: '跨作交接', episode: { projectId: projectB.id, projectRoot: projectRootB, productionOrder: 2 } });
    expect(linked[1]!.episode.episodeId).not.toBe(linked[0]!.episode.episodeId);
    await render(projectA, projectRootA, 3);
    expect(link()).toBeUndefined();
    expect(host.textContent).toContain('跨设备表演交接清单');
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('B54 selects only eligible completed files and rejects a late receipt after the reviewed choice changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = graphicFaceProject(), actor = project.characters[0]!;
  const action = { id: 'action-a', name: 'A', animationId: FACE_GRAPHIC_ID,
    placement: { offsetX: 0, offsetY: 0, scale: 1 } };
  const event = { type: 'character-action' as const, id: 'same-event', actionId: action.id, layerId: IDS.layerChar, startMs: 0, endMs: 500 };
  const source = { ...project, characters: [{ ...actor, actions: [action] }, ...project.characters.slice(1)],
    shots: project.shots.map(shot => ({ ...shot, timelineEvents: [event] })) };
  const first = '91000000-0000-4000-8000-000000000011', second = '91000000-0000-4000-8000-000000000012';
  const fileRow = { projectId: project.id, state: 'completed', canReview: true, dirty: false, format: 'mp4',
    deliverySpec: { scope: { kind: 'project' } }, capturedAt: '2026-01-01T00:00:00.000Z' };
  const queue = vi.fn(async () => ({ ok: true, data: { offset: 0, total: 4, items: [
    { ...fileRow, jobId: first, outputPath: 'C:\\output\\first.mp4' },
    { ...fileRow, jobId: second, outputPath: '/output/second.mp4' },
    { ...fileRow, projectId: 'other', jobId: 'excluded-project', outputPath: '/output/private.mp4' },
    { ...fileRow, format: 'gif', jobId: 'excluded-gif', outputPath: '/output/silent.gif' },
  ] } }));
  const answer = (jobId?: string) => ({ ok: true, data: {
    definitionHash: 'd'.repeat(64), performanceHash: 'e'.repeat(64),
    ...(jobId && { finishedEvidence: { jobId, projectSha256: 'a'.repeat(64), occurrenceId: '91000000-0000-4000-8000-000000000013',
      startFrame: 2, endFrame: 6, capturedAt: '2026-01-01T00:00:00.000Z', cameraMode: 'static' }, finishedEvidenceHash: 'b'.repeat(64) }),
  } });
  let finish!: (value: ReturnType<typeof answer>) => void;
  const delayed = new Promise<ReturnType<typeof answer>>(resolve => { finish = resolve; });
  const calls = vi.fn(async ({ command }: { command: DesktopSeriesCommand }) => {
    if (command.action === 'performance-context') return { ok: true, data: { links: [{ seriesId: 'series', episodeId: 'e1', label: 'E1', handoffRecipients: [{ episodeId: 'e2', label: 'E2' }] }] } };
    if (command.action === 'query') return { ok: true, data: { resources: [], recommendations: [], counterexamples: [], excludedRecommendations: [], retainedMethods: [] } };
    if (command.action === 'review-performance') return command.finishedJobId === first ? delayed : answer(command.finishedJobId);
    return { ok: true, data: {} };
  });
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: calls }, exportPreparation: { queue } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const label = (name: string) => [...host.querySelectorAll('label')].find(row => row.firstChild?.textContent?.trim() === name)!;
  const choice = () => label('正式成片（选填）').querySelector('select')!;
  const button = (name: string) => [...host.querySelectorAll('button')].find(row => row.textContent === name)!;
  const setText = async (name: string, value: string) => act(async () => {
    const input = label(name).querySelector('input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const select = async (node: HTMLSelectElement, value: string) => act(async () => {
    node.value = value; node.dispatchEvent(new Event('change', { bubbles: true }));
  });
  try {
    await act(async () => root.render(createElement(PerformanceNotesDialog, {
      snapshot: { project: source, projectRoot: '/saved.pandastage', dirty: false, revision: 1 },
      shotId: IDS.shot, openInstanceId: 1, onClose: vi.fn(),
    })));
    await select(label('动作').querySelector('select')!, event.id);
    await setText('记录人', '导演'); await setText('理由', '理由'); await setText('适用条件', '条件');
    await act(async () => button('查看已完成成片').click());
    expect([...choice().options].map(row => row.value)).toEqual(['', first, second]);
    expect(choice().textContent).toContain('first.mp4');
    expect(choice().textContent).not.toContain('private.mp4');
    await select(choice(), first);
    await act(async () => button('确认评审此已保存片段').click());
    expect(choice().disabled).toBe(true);
    // Scope can change to a motion-only review while the queue proof is in
    // flight; the previously selected film may no longer authorize anything.
    await select(label('范围').querySelector('select')!, 'work-motion');
    await act(async () => finish(answer(first)));
    await select(label('范围').querySelector('select')!, 'series');
    expect(button('认可本段').disabled).toBe(true);
    expect(host.textContent).not.toContain('已核对成片帧');
    await select(choice(), second);
    await act(async () => button('确认评审此已保存片段').click());
    expect(button('认可本段').disabled).toBe(false);
    expect(host.textContent).toContain('已核对成片帧 2–6');
    await act(async () => button('认可本段').click());
    const approvals = () => calls.mock.calls.map(([request]) => request.command).filter(command => command.action === 'approve-resource');
    expect(approvals()).toEqual([expect.objectContaining({ finishedJobId: second, expectedFinishedEvidenceHash: 'b'.repeat(64) })]);
    await select(choice(), '');
    expect(button('认可本段').disabled).toBe(true);
    await act(async () => button('确认评审此已保存片段').click());
    await act(async () => button('认可本段').click());
    expect(approvals().at(-1)).not.toHaveProperty('finishedJobId');
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('backs up selected saved decisions and restores only explicitly selected eligible history', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = graphicFaceProject();
  const backupId = 'b893cf57-d180-4df1-99ad-57be4e7e574e';
  const key = 'a'.repeat(64), token = 'b'.repeat(64), secondKey = 'c'.repeat(64), secondToken = 'd'.repeat(64);
  let finishRestore: (() => void) | undefined;
  let deferRestore = true;
  const calls = vi.fn(async ({ command }: { command: DesktopSeriesCommand }) => {
    WorkbenchPerformanceCommandSchema.parse(command);
    if (command.action === 'performance-context') return { ok: true, data: { links: [{ seriesId: 'series', episodeId: 'e1', label: 'E1' }] } };
    if (command.action === 'query') return { ok: true, data: { resources: [], recommendations: [], counterexamples: [], excludedRecommendations: [],
      styleDecisions: [{ key, style: '慢', method: '保存的表演决定', director: '导演', state: 'held', examples: [], counterexamples: [], constraints: [] },
        { key: secondKey, style: '慢', method: '另一个表演决定', director: '导演', state: 'held', examples: [], counterexamples: [], constraints: [] }] } };
    if (command.action === 'list-style-decision-backups') return { ok: true, data: { backups: [{ backupId, ordinal: 1, count: 3 }] } };
    if (command.action === 'preview-style-decision-backup') return { ok: true, data: { rows: [
      { key, title: '开场停顿', style: '慢', originalState: 'activated', restoreStatus: 'held-only', token },
      { key: secondKey, title: '离场停顿', style: '慢', originalState: 'activated', restoreStatus: 'held-only', token: secondToken },
      { key: 'e'.repeat(64), title: '旧试验', style: '快', originalState: 'held', restoreStatus: 'denied', token: 'f'.repeat(64) },
    ] } };
    if (command.action === 'restore-style-decision-backup') {
      if (deferRestore) await new Promise<void>(resolve => { finishRestore = resolve; });
      return { ok: true, data: { status: 'restored-held' } };
    }
    return { ok: true, data: {} };
  });
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: calls } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const render = (revision: number) => act(async () => root.render(createElement(PerformanceNotesDialog, {
    snapshot: { project, projectRoot: '/saved.pandastage', dirty: false, revision },
    shotId: IDS.shot, openInstanceId: 1, onClose: vi.fn(),
  })));
  const section = () => host.querySelector('[aria-label="本作品风格决定备份"]')!;
  const button = (name: string) => [...section().querySelectorAll('button')].find(row => row.textContent === name)!;
  try {
    await render(1);
    await act(async () => [...section().querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].forEach(row => row.click()));
    expect(button('备份选中决定').disabled).toBe(true);
    const titleInputs = [...section().querySelectorAll<HTMLInputElement>('input[maxlength="80"]')];
    const setTitle = (el: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => { setTitle(titleInputs[0]!, '开场停顿'); setTitle(titleInputs[1]!, '开场停顿'); });
    expect(button('备份选中决定').disabled).toBe(true);
    await act(async () => setTitle(titleInputs[1]!, '离场停顿'));
    expect(button('备份选中决定').disabled).toBe(false);
    await act(async () => button('备份选中决定').click());
    expect(calls.mock.calls.map(([request]) => request.command)).toContainEqual(expect.objectContaining({
      action: 'backup-style-decisions', episodeId: 'e1', decisionKeys: [key, secondKey], titles: ['开场停顿', '离场停顿'],
    }));
    await act(async () => button('查看本地备份').click());
    await act(async () => button('预览备份 1（3 条）').click());
    const radios = [...section().querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios).toHaveLength(3);
    expect(radios[2]!.disabled).toBe(true);
    expect(radios[0]!.parentElement?.textContent).toContain('开场停顿');
    expect(radios[1]!.parentElement?.textContent).toContain('离场停顿');
    expect(button('仅恢复选中历史决定').disabled).toBe(true);
    expect(section().textContent).not.toContain(backupId);
    await act(async () => radios[0]!.click());
    expect(button('仅恢复选中历史决定').disabled).toBe(false);
    await render(2);
    expect(section().querySelector('input[type="radio"]')).toBeNull();
    await act(async () => button('查看本地备份').click());
    await act(async () => button('预览备份 1（3 条）').click());
    await act(async () => [...section().querySelectorAll<HTMLInputElement>('input[type="radio"]')][1]!.click());
    await act(async () => button('仅恢复选中历史决定').click());
    await render(3);
    const queryCount = calls.mock.calls.filter(([request]) => request.command.action === 'query').length;
    await act(async () => finishRestore!());
    expect(host.textContent).not.toContain('已仅恢复一条历史决定');
    expect(calls.mock.calls.filter(([request]) => request.command.action === 'query')).toHaveLength(queryCount);
    deferRestore = false;
    await act(async () => button('查看本地备份').click());
    await act(async () => button('预览备份 1（3 条）').click());
    await act(async () => [...section().querySelectorAll<HTMLInputElement>('input[type="radio"]')][1]!.click());
    await act(async () => button('仅恢复选中历史决定').click());
    expect(calls.mock.calls.map(([request]) => request.command).filter(command => command.action === 'restore-style-decision-backup')).toEqual([
      expect.objectContaining({ episodeId: 'e1', backupId, decisionKey: secondKey, expectedToken: secondToken }),
      expect.objectContaining({ episodeId: 'e1', backupId, decisionKey: secondKey, expectedToken: secondToken }),
    ]);
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});
