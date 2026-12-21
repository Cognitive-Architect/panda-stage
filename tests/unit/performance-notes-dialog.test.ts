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
    approvalHistory: [{ director: 'Director', note: '保留 A 的场记', scope: { kind: 'series' }, outcome: 'source-replaced' }] };
  const calls = vi.fn(async ({ command }: { command: DesktopSeriesCommand }) => {
    if (command.action === 'performance-context') {
      return { ok: true, data: { links: [{ seriesId: 'series', episodeId: 'e1', label: 'E1' }] } };
    }
    WorkbenchPerformanceCommandSchema.parse(command);
    if (command.action === 'query') return { ok: true, data: {
      resources: command.resourceRecordId === legacy.id ? [legacy] : [], recommendations: [], counterexamples: [], excludedRecommendations: [],
      retainedMethods: command.resourceRecordId ? [{ resourceRecordId: 'retained', sourceEpisodeId: 'e1',
        scope: { kind: 'series' }, sourceEvidence: 'verified',
        text: command.resourceRecordId === legacy.id ? '同一次结果的正式说明' : '前一次结果的正式说明' }] : [],
    } };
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
    expect(share()).toBeUndefined();
    await select('用途', 'example');
    expect(share()?.checked).toBe(false);
    await press('认可本段');
    const approved = calls.mock.calls.map(([request]) => request.command).find(command => command.action === 'approve-resource');
    expect(approved).toMatchObject({ approval: { scope: { kind: 'series' } } });
    expect(approved).not.toHaveProperty('expectedSceneContextHash');
    await render('action-a', 3);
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
